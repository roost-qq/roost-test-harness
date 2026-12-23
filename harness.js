#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { HARNESS_ROOT, RUNS_DIR, DSH_ROOST, LLMSPY_BASE, providerBaseUrl, localFetch } from './lib/paths.js';
import { discoverTools, argumentsFor } from './lib/tools.js';
import { loadScenario, generateScenarios } from './lib/scenario.js';
import { prepareRunConfig, startMock, stopMock, seenClear, seenEntries } from './lib/mock.js';
import { ping, requests, requestDetail } from './lib/llmspy.js';
import { evaluateExpectations, applyReviewState, baselineFingerprint, setReviewStatus, renderReport, loadState } from './lib/findings.js';
import { collectCapture } from './lib/capture.js';
import { writeMockProviderPatch } from './lib/provider.js';

const argv = process.argv.slice(2);
const cmd = argv[0];
const flag = (name, def) => {
  const eq = argv.find(a => a.startsWith(name + '='));
  if (eq !== undefined) return eq.slice(name.length + 1);
  const i = argv.indexOf(name);
  return i >= 0 ? (argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : true) : def;
};

function out(obj, code = 0) {
  console.log(JSON.stringify(obj, null, 2));
  process.exitCode = code;
}

async function directHttpRun(scenario, runId) {
  const { names } = discoverTools();
  const tools = scenario.mock?.steps?.length
    ? [...new Set(scenario.mock.steps.map(s => s.tool).filter(Boolean))].map(name => ({
        type: 'function',
        function: { name, parameters: { type: 'object', properties: {}, required: [] } },
      }))
    : names.slice(0, 1).map(name => ({ type: 'function', function: { name, parameters: { type: 'object', properties: {} } } }));
  const messages = [];
  if (scenario.system) messages.push({ role: 'system', content: scenario.system });
  messages.push({ role: 'user', content: scenario.text || `run-id:${runId}` });
  const url = `${providerBaseUrl(scenario.id)}/chat/completions`;
  const maxTurns = Math.max(1, (scenario.mock?.steps?.length || 1) + 2);
  for (let turn = 0; turn < maxTurns; turn++) {
    const res = await localFetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer local-test-key' },
      body: JSON.stringify({ model: 'roost-test-model', messages, tools, stream: false }),
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) return { status: res.status, body: await res.text() };
    const data = await res.json();
    const msg = data.choices?.[0]?.message;
    if (!msg?.tool_calls?.length) return { status: res.status, body: data };
    messages.push({ role: 'assistant', content: msg.content, tool_calls: msg.tool_calls });
    for (const tc of msg.tool_calls) {
      messages.push({ role: 'tool', tool_call_id: tc.id, content: '{"ok":true}' });
    }
  }
  return { status: 200, body: { note: 'max turns reached' } };
}

async function injectViaHost(scenario, runId, panelUrl) {
  if (!panelUrl) throw new Error('roost-host/1 injection requires --panel-url <fixture panel base URL>');
  const body = {
    runId,
    scenario: scenario.id,
    chat: scenario.chat,
    sender: scenario.sender,
    text: `${scenario.text || ''} [run-id:${runId}]`,
    kind: scenario.kind || 'group',
  };
  const url = scenario.via === '/v1/message'
    ? `${panelUrl}/v1/message`
    : `${panelUrl}/roost-host/1`;
  const res = await localFetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  });
  return { status: res.status, body: await res.text() };
}

async function cmdRun() {
  const scenarioArg = flag('--scenario');
  if (!scenarioArg || scenarioArg === true) throw new Error('usage: harness run --scenario <yaml|id> [--panel-url ...] [--fixture-home ...]');
  const scenario = loadScenario(scenarioArg);
  const runId = `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  const runDir = path.join(RUNS_DIR, `${runId}-${scenario.id}`);
  fs.mkdirSync(runDir, { recursive: true });
  const start = Date.now();
  const project = `roost-test-${scenario.id}`;
  const fixtureHome = flag('--fixture-home', null);
  const panelUrl = flag('--panel-url', null);
  let child = null;
  let result;
  try {
    const configDir = prepareRunConfig(runDir, scenario);
    child = await startMock(configDir);
    await seenClear();
    if (fixtureHome) writeMockProviderPatch(fixtureHome, scenario.id);
    if (scenario.via === 'direct-http') {
      result = await directHttpRun(scenario, runId);
    } else {
      result = await injectViaHost(scenario, runId, panelUrl);
    }
    const seen = await seenEntries();
    let records = await requests({ project, since: new Date(start - 2000).toISOString(), wait: 3, limit: 100 });
    if (!records.length) records = await requests({ project, since: new Date(start - 2000).toISOString(), limit: 100 });
    const fullRecords = await Promise.all(records.map(r => requestDetail(r.id).catch(() => r)));
    const evaluation = evaluateExpectations(scenario, fullRecords, seen);
    const fingerprint = baselineFingerprint(evaluation.findings);
    const findings = applyReviewState(evaluation.findings.map(f => ({ ...f, fingerprint })));
    const end = Date.now();
    const capture = await collectCapture({
      runDir, runId, scenarioId: scenario.id, chatId: scenario.chat?.id,
      start, end, fixtureHome, fixturePanelUrl: panelUrl,
    });
    const report = {
      schemaVersion: 1, runId, scenario: scenario.id, via: scenario.via,
      start: new Date(start).toISOString(), end: new Date(end).toISOString(),
      recordCount: records.length, findings,
      baselineFingerprint: fingerprint,
      recordIds: records.map(r => r.id),
      injection: result,
    };
    fs.writeFileSync(path.join(runDir, 'report.json'), JSON.stringify(report, null, 2), 'utf8');
    fs.writeFileSync(path.join(runDir, 'seen.json'), JSON.stringify(seen, null, 2), 'utf8');
    const html = renderReport(runDir, report);
    const exitCode = findings.some(f => f.level === 'P0' && !f.suppressed) ? 1
      : findings.some(f => !f.suppressed) ? 2 : 0;
    out({
      ok: exitCode === 0,
      exitCode,
      runId,
      scenario: scenario.id,
      recordCount: records.length,
      findings,
      captureSources: capture.sources.map(s => ({ source: s.source, available: s.available })),
      report: path.join(runDir, 'report.json'),
      html,
      reliability: 'env-error=3',
    }, exitCode);
  } finally {
    if (child) { try { child.kill('SIGKILL'); } catch {} await stopMock(); }
  }
}

async function cmdStack() {
  const info = await ping();
  if (flag('--json', false)) return out({ llmspy: info });
  console.log(info ? `LLMSpy running on ${LLMSPY_BASE} (v${info.version})` : `LLMSpy not running; start with Node 26 and LLMSPY_UPSTREAMS=mock=http://127.0.0.1:8100`);
}

async function cmdPlan() {
  const tools = discoverTools();
  let changed = [];
  try {
    const { execFileSync } = await import('node:child_process');
    const diff = execFileSync('git', ['-C', DSH_ROOST, 'diff', '--name-only', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    changed = diff.trim().split('\n').filter(Boolean);
  } catch { changed = ['<git unavailable: full matrix suggested>']; }
  const scenarios = fs.readdirSync(path.join(HARNESS_ROOT, 'scenarios')).filter(f => f.endsWith('.yaml')).map(f => f.replace(/\.yaml$/, ''));
  const affected = changed.some(c => /tool-loader|host|permission/i.test(c))
    ? scenarios
    : scenarios.filter(s => changed.some(c => s.includes(c.replace(/[^a-z0-9-]/gi, '-').toLowerCase())));
  out({ changed, suggestedScenarios: (affected.length ? affected : scenarios).map(id => ({ id, reason: 'tool-surface / regression coverage' })), toolCount: tools.count });
}

async function cmdEvidence() {
  const key = argv[1];
  if (!key) throw new Error('usage: harness evidence <scenario#index|run-id> [--full]');
  const full = flag('--full', false);
  const runs = fs.existsSync(RUNS_DIR) ? fs.readdirSync(RUNS_DIR).sort().reverse() : [];
  let report = null;
  let runDir = null;
  for (const d of runs) {
    const p = path.join(RUNS_DIR, d, 'report.json');
    if (!fs.existsSync(p)) continue;
    const r = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (d.includes(key) || r.runId === key || (r.findings || []).some(f => f.key === key || `${f.scenario}#${f.assertionIndex}` === key)) {
      report = r; runDir = path.join(RUNS_DIR, d); break;
    }
  }
  if (!report) throw new Error(`no run/finding matching: ${key}`);
  const findings = report.findings.filter(f => !full || f.key === key || `${f.scenario}#${f.assertionIndex}` === key);
  const evidence = {
    runId: report.runId, scenario: report.scenario, findingCount: findings.length,
    findings: findings.map(f => ({
      level: f.level, key: f.key, expected: f.expected, actual: f.actual,
      evidence: f.evidence, review: f.review, suppressed: f.suppressed,
    })),
    ...(full ? { seen: JSON.parse(fs.readFileSync(path.join(runDir, 'seen.json'), 'utf8')) } : {}),
  };
  out(evidence);
}

async function cmdDiff() {
  const baseline = flag('--baseline');
  if (!baseline) throw new Error('usage: harness diff --baseline <run-id>');
  const runs = fs.existsSync(RUNS_DIR) ? fs.readdirSync(RUNS_DIR).sort().reverse() : [];
  const target = runs.find(d => d.includes(baseline));
  const latest = runs.find(d => fs.existsSync(path.join(RUNS_DIR, d, 'report.json')));
  if (!target || !latest) throw new Error('baseline or latest run not found');
  const a = JSON.parse(fs.readFileSync(path.join(RUNS_DIR, target, 'report.json'), 'utf8'));
  const b = JSON.parse(fs.readFileSync(path.join(RUNS_DIR, latest, 'report.json'), 'utf8'));
  out({
    baseline: a.runId, current: b.runId,
    baselineFingerprint: { before: a.baselineFingerprint, after: b.baselineFingerprint, changed: a.baselineFingerprint !== b.baselineFingerprint },
    findingCount: { before: a.findings.length, after: b.findings.length },
    added: b.findings.filter(f => !a.findings.some(x => x.key === f.key)).map(f => f.key),
    removed: a.findings.filter(f => !b.findings.some(x => x.key === f.key)).map(f => f.key),
  });
}

async function cmdReview() {
  const [key, status] = argv.slice(1);
  if (!key || !['confirmed', 'false-positive', 'follow-up', 'pending'].includes(status)) {
    throw new Error('usage: harness review <scenario#index> <confirmed|false-positive|follow-up|pending>');
  }
  const runs = fs.existsSync(RUNS_DIR) ? fs.readdirSync(RUNS_DIR).sort().reverse() : [];
  let fingerprint = '';
  for (const d of runs) {
    const p = path.join(RUNS_DIR, d, 'report.json');
    if (!fs.existsSync(p)) continue;
    const r = JSON.parse(fs.readFileSync(p, 'utf8'));
    const f = r.findings.find(x => x.key === key || `${x.scenario}#${x.assertionIndex}` === key);
    if (f) { fingerprint = f.fingerprint || r.baselineFingerprint; break; }
  }
  out({ key, status, fingerprint, record: setReviewStatus(key, status, fingerprint) });
}

async function main() {
  switch (cmd) {
    case 'stack': return await cmdStack();
    case 'plan': return await cmdPlan();
    case 'gen': {
      const i = argv.indexOf('--tool');
      if (i < 0 || !argv[i + 1]) throw new Error('usage: harness gen --tool <name>');
      const list = generateScenarios(argv[i + 1]);
      if (flag('--write', false)) {
        fs.mkdirSync(path.join(HARNESS_ROOT, 'scenarios', 'generated'), { recursive: true });
        for (const s of list) {
          fs.writeFileSync(path.join(HARNESS_ROOT, 'scenarios', 'generated', `${s.id}.yaml`),
            `schemaVersion: 1\nid: ${s.id}\nvia: ${s.via}\nchat:\n  kind: ${s.chat.kind}\n  id: ${s.chat.id}\nsender:\n  bucket: ${s.sender.bucket}\n  name: ${s.sender.name}\n  userId: ${s.sender.userId}\ntext: ${s.text}\nmock:\n  steps:\n    - tool: ${s.mock.steps[0].tool}\n      arguments: ${JSON.stringify(s.mock.steps[0].arguments)}\nexpect:\n${s.expect.map(e => `  - level: ${e.level}\n    type: ${e.type}\n    tool: ${e.tool}\n    arguments: ${JSON.stringify(e.arguments)}`).join('\n')}\n`, 'utf8');
        }
      }
      return out({ tool: argv[i + 1], count: list.length, scenarios: list });
    }
    case 'run': return await cmdRun();
    case 'evidence': return await cmdEvidence();
    case 'diff': return await cmdDiff();
    case 'review': return await cmdReview();
    case 'gui': {
      const { spawnSync } = await import('node:child_process');
      const PY = path.join(HARNESS_ROOT, '..', 'tools', 'heybox-crawler', '.venv', 'Scripts', 'python.exe');
      const suite = flag('--suite', 'shell') === true ? 'shell' : flag('--suite', 'shell');
      const runDir = path.join(RUNS_DIR, `gui-${Date.now()}`);
      fs.mkdirSync(runDir, { recursive: true });
      const report = path.join(runDir, 'gui-report.json');
      const url = flag('--url', '');
      const scenario = flag('--scenario', 'smoke-tool-call');
      const scenarioId = scenario === true ? 'smoke-tool-call' : scenario;
      let cmd, args;
      if (suite === 'l3') {
        const fixtureHome = flag('--fixture-home', path.join(HARNESS_ROOT, 'fixture', `dsh-home-${Date.now()}`));
        writeMockProviderPatch(fixtureHome, scenarioId);
        cmd = process.execPath;
        args = [path.join(HARNESS_ROOT, 'lib', 'l3.mjs'), '--scenario', scenarioId,
          '--fixture-home', fixtureHome, '--report', report];
      } else {
        cmd = PY;
        args = [path.join(HARNESS_ROOT, 'lib', 'gui.py'), '--suite', suite, '--report', report];
        if (url && url !== true) args.push('--url', url);
        if (flag('--mock', false)) args.push('--mock');
        if (scenario !== 'smoke-tool-call') args.push('--scenario', scenarioId);
      }
      const r = spawnSync(cmd, args, { encoding: 'utf8' });
      if (r.stdout) process.stdout.write(r.stdout);
      if (r.stderr) process.stderr.write(r.stderr);
      process.exitCode = r.status ?? 3;
      return;
    }
    case 'sync': {
      const { spawnSync } = await import('node:child_process');
      const r = spawnSync(process.execPath, [path.join(HARNESS_ROOT, 'sync-kernel.js')], { encoding: 'utf8' });
      if (r.stdout) process.stdout.write(r.stdout);
      if (r.stderr) process.stderr.write(r.stderr);
      process.exitCode = r.status ?? 3;
      return;
    }
    case 'tools': return out(discoverTools());
    default:
      return out({ usage: 'harness <stack|plan|gen|run|evidence|diff|review|tools|gui>', llmsTxt: path.join(HARNESS_ROOT, 'llms.txt') });
  }
}

main().catch(e => {
  console.error(JSON.stringify({ ok: false, exitCode: 3, error: e.message }, null, 2));
  process.exitCode = 3;
});
