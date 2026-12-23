import fs from 'node:fs';
import path from 'node:path';
import { FINDINGS_STATE, REPORTS_DIR } from './paths.js';

const LEVEL_RANK = { P0: 0, P1: 1, P2: 2 };

export function loadState() {
  if (fs.existsSync(FINDINGS_STATE)) {
    try { return JSON.parse(fs.readFileSync(FINDINGS_STATE, 'utf8')); } catch { /* reset */ }
  }
  return { version: 1, items: {} };
}

export function saveState(state) {
  fs.mkdirSync(REPORTS_DIR, { recursive: true });
  fs.writeFileSync(FINDINGS_STATE, JSON.stringify(state, null, 2), 'utf8');
}

export function findingKey(runId, scenarioId, assertionIndex) {
  return `${scenarioId}::#${assertionIndex}`;
}

/** 审核状态键绑定基线指纹；代码变动后复发会重新浮现，不静默跳过。 */
export function baselineFingerprint(findings) {
  const parts = findings
    .map(f => `${f.scenario}:${f.assertionIndex}:${f.expectedSignature || ''}`)
    .sort();
  let h = 2166136261;
  for (const ch of parts.join('|')) {
    h ^= ch.charCodeAt(0);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

export function applyReviewState(findings, state = loadState()) {
  return findings.map(f => {
    const rec = state.items[f.key];
    const suppressed = rec && rec.status === 'confirmed' && rec.fingerprint === f.fingerprint;
    return { ...f, review: rec?.status || 'pending', suppressed: Boolean(suppressed) };
  });
}

export function setReviewStatus(key, status, fingerprint) {
  const state = loadState();
  state.items[key] = { status, fingerprint, updatedAt: new Date().toISOString() };
  saveState(state);
  return state.items[key];
}

/** 从一次 run 的 LLMSpy 完整记录与 /seen 中评估 expect 断言。 */
export function evaluateExpectations(scenario, records, seen = []) {
  const findings = [];
  const toolCalls = [];
  const seenMessages = [];
  const history = [];
  let status = null;
  for (const r of records) {
    status = r.response?.status ?? status;
    const body = r.request?.body ?? r.body ?? null;
    if (body) {
      try {
        const parsed = typeof body === 'string' ? JSON.parse(body) : body;
        if (Array.isArray(parsed.messages)) history.push(...parsed.messages);
      } catch { /* ignore */ }
    }
    const llm = r.llm || {};
    const output = llm.output || {};
    const parts = output.parts || [];
    for (const p of parts) {
      if (p.type === 'tool_call' || p.toolCall) {
        toolCalls.push({
          tool: p.name || p.toolCall?.name || p.tool?.name,
          arguments: p.input ?? p.toolCall?.arguments ?? p.arguments ?? p.tool?.arguments,
          recordId: r.id,
        });
      }
    }
    if (typeof r.response?.body === 'string') {
      try {
        const resp = JSON.parse(r.response.body);
        for (const c of resp.choices || []) {
          for (const tc of c.message?.tool_calls || []) {
            toolCalls.push({
              tool: tc.function?.name,
              arguments: tc.function?.arguments,
              recordId: r.id,
            });
          }
          if (c.message?.content) seenMessages.push(c.message.content);
        }
      } catch { /* ignore */ }
    }
  }
  for (const s of seen) {
    try {
      const parsed = typeof s.message === 'string' ? JSON.parse(s.message) : s.message;
      if (parsed?.messages) history.push(...parsed.messages);
    } catch { /* ignore */ }
  }
  const allText = JSON.stringify({ history, seenMessages });
  const steps = scenario.mock?.steps || [];
  const expectedCalls = steps.filter(s => s.tool).map(s => ({
    tool: s.tool,
    arguments: JSON.stringify(s.arguments ?? {}),
  }));

  scenario.expect.forEach((exp, idx) => {
    let ok = false;
    let actual = '';
    let expected = '';
    let evidence = { recordIds: records.map(r => r.id) };
    switch (exp.type) {
      case 'tool_call': {
        const want = { tool: exp.tool, arguments: exp.arguments ? JSON.stringify(exp.arguments) : undefined };
        expected = JSON.stringify(want);
        const hit = toolCalls.find(c => c.tool === exp.tool &&
          (want.arguments === undefined || normalizeArgs(c.arguments) === normalizeArgs(want.arguments)));
        ok = Boolean(hit);
        actual = hit ? JSON.stringify({ tool: hit.tool, arguments: hit.arguments }) :
          JSON.stringify(toolCalls.map(c => ({ tool: c.tool, arguments: c.arguments })));
        if (hit) evidence = { recordId: hit.recordId, tool: hit.tool, arguments: hit.arguments };
        break;
      }
      case 'status':
        expected = String(exp.status ?? 200);
        actual = String(status ?? 'no-response');
        ok = actual === expected;
        break;
      case 'no_error':
        expected = 'no failed calls';
        actual = records.filter(r => r.error || (r.response?.status ?? 200) >= 400).map(r => `${r.id}:${r.response?.status}`).join(',') || 'none';
        ok = actual === 'none';
        break;
      case 'not_contains':
        expected = `absence of "${exp.text}"`;
        ok = !allText.includes(exp.text);
        actual = ok ? 'absent' : 'FOUND in history';
        break;
      case 'text_contains':
        expected = `contains "${exp.text}"`;
        ok = seenMessages.some(m => m.includes(exp.text));
        actual = seenMessages.join(' | ') || 'no assistant text';
        break;
      case 'max_turns':
        expected = `<= ${exp.turns}`;
        actual = String(records.length);
        ok = records.length <= exp.turns;
        break;
      default:
        ok = false;
        actual = 'unknown assertion';
    }
    if (!ok) {
      findings.push({
        level: exp.level,
        type: exp.type,
        scenario: scenario.id,
        assertionIndex: idx,
        key: findingKey('', scenario.id, idx),
        expected,
        actual,
        expectedSignature: JSON.stringify(expectedCalls),
        evidence,
      });
    }
  });
  return { findings, toolCalls, history, seenMessages };
}

function normalizeArgs(a) {
  if (a === undefined || a === null) return '';
  if (typeof a === 'object') return JSON.stringify(a, Object.keys(a).sort());
  try { return JSON.stringify(JSON.parse(String(a)), Object.keys(JSON.parse(String(a))).sort()); }
  catch { return String(a); }
}

export function renderReport(runDir, report) {
  const findings = (report.findings || []).sort((a, b) => LEVEL_RANK[a.level] - LEVEL_RANK[b.level]);
  const rows = findings.map(f => `<tr><td>${f.level}</td><td>${f.scenario}#${f.assertionIndex}</td><td>${escapeHtml(f.type)}</td><td>${escapeHtml(f.expected)}</td><td>${escapeHtml(f.actual)}</td><td>${escapeHtml(f.review || 'pending')}</td></tr>`).join('\n');
  const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>roost-test-harness · ${escapeHtml(report.runId)}</title>
<style>body{font:14px/1.5 system-ui,sans-serif;background:#14161a;color:#e6e8ec;margin:24px}table{border-collapse:collapse;width:100%}th,td{border:1px solid #333;padding:6px 10px;text-align:left;vertical-align:top}th{background:#20242c}P0{color:#ff6b6b;font-weight:700}P1{color:#ffd166}P2{color:#8ecae6}code{color:#9cdcfe}</style></head><body>
<h1>roost-test-harness 审阅清单</h1><p>runId: <code>${escapeHtml(report.runId)}</code> · 场景: <code>${escapeHtml(report.scenario)}</code> · 记录数: ${report.recordCount} · findings: ${findings.length}</p>
<table><thead><tr><th>级别</th><th>定位</th><th>断言</th><th>期望</th><th>实际</th><th>审核状态</th></tr></thead><tbody>${rows || '<tr><td colspan="6">无异常</td></tr>'}</tbody></table>
<h2>证据入口</h2><ul><li>LLMSpy 项目: <code>/@roost-test-${escapeHtml(report.scenario)}/mock</code></li><li>run 目录: <code>${escapeHtml(runDir)}</code></li></ul></body></html>`;
  const file = path.join(runDir, 'report.html');
  fs.writeFileSync(file, html, 'utf8');
  return file;
}

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
