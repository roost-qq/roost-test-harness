#!/usr/bin/env node
/**
 * 真实小模型旁路探针（默认不并入门禁 ok）。
 *
 * 前提：本机 Ollama 在线且已导入 roost-probe。
 * 只把 main 类请求经 mock-live outputMode:'real' 转发到 Ollama；
 * title/review 仍由 mock 确定性应答，LLMSpy 抓包与 seen.jsonl 照常生效。
 *
 * 用法：node --import <tsx> mock-live/v040/real-probe.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import * as agent from '../agent-client.mjs';
import { REPORTS, DSH_ROOT, makeReport, flushReport, stage } from './common.mjs';
import { CASES, caseTag, SECRET_MARKERS } from './matrix-cases.mjs';
import { EXT_CASES, caseTag as extCaseTag } from './ext-cases.mjs';
import { PROBE_SCENARIOS, scenarioTag, buildExtProbeRules } from './ext-probe-scenarios.mjs';
import { createMatrixEnv } from './sandbox-env.mjs';
import { startChainRuntime, readHostToken } from './chain-runtime.mjs';
import { EXT_API_PORT } from './ext-provision.mjs';
import { systemTextOf, namesOf } from './matrix-assert.mjs';

const TAG = `REAL-${Date.now()}`;
const OUT = process.env.REAL_PROBE_OUT || path.join(REPORTS, 'real-probe.json');
const REAL_BASE = process.env.OLLAMA_BASE_URL || 'http://127.0.0.1:11434';
const log = stage('real-probe');
const report = makeReport('real-probe', { tag: TAG, upstream: REAL_BASE,
  findings: [], discoveries: [], scenarios: {} });
const flush = () => flushReport(report, OUT);

function promptStats(body = {}) {
  const { text, developerChars, userChars } = systemTextOf(body);
  return { totalChars: text.length, developerChars, userChars,
    secrets: SECRET_MARKERS.filter(s => text.includes(s)), promiseLeak: /\[object Promise\]/.test(text) };
}

function blocksOf(m) {
  return Array.isArray(m.content) ? m.content : [];
}

function openAiToolUse(m) {
  return (m.tool_calls || []).filter(tc => tc?.function?.name)
    .map(tc => ({ id: tc.id, name: tc.function.name, arguments: tc.function.arguments }));
}

function contentToolUse(m) {
  return blocksOf(m).filter(b => b?.type === 'tool_use')
    .map(b => ({ id: b.id, name: b.name, input: b.input }));
}

function directToolResult(m) {
  return m?.role === 'tool' ? [{ id: m.tool_call_id, content: String(m.content || '').slice(0, 200) }] : [];
}

function contentToolResults(m) {
  return blocksOf(m).filter(b => b?.type === 'tool_result')
    .map(b => ({ id: b.tool_use_id, content: String(b.content || '').slice(0, 200) }));
}

function scanMessages(messages, state) {
  for (const m of messages) {
    state.toolUse.push(...openAiToolUse(m), ...contentToolUse(m));
    state.toolResults.push(...directToolResult(m), ...contentToolResults(m));
  }
}

async function pollToolChain(since, state) {
  const list = await agent.getSeen(100);
  const main = (list.items || []).filter(x => (x.seq || 0) > since && x.requestKind === 'main');
  for (const it of main) {
    if (it.toolError) state.toolError = it.toolError;
    scanMessages((await agent.getDetail(it.id))?.body?.messages || [], state);
  }
}

async function collectToolChain(since, t0) {
  const state = { toolUse: [], toolResults: [], toolError: null };
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    await pollToolChain(since, state);
    if (state.toolResults.length || Date.now() - t0 > 20000) break;
    await new Promise(r => setTimeout(r, 400));
  }
  return state;
}

function promptDiscovery(c, item) {
  if (item.prompt.secrets.length || item.prompt.promiseLeak) {
    report.discoveries.push({ caseId: c.id, layer: 'prompt', kind: 'prompt_leak', detail: item.prompt });
  }
}

function toolsDiscovery(c, item, denied) {
  const leaked = item.tools.filter(n => denied.includes(n));
  if (leaked.length) report.discoveries.push({ caseId: c.id, layer: 'tools', kind: 'policy_boundary_not_enforced',
    leaked, predictedDeniedCount: denied.length, sentToolCount: item.toolCount });
}

function missingToolResults(chain) {
  return chain.toolUse.length && !chain.toolResults.length;
}

function resultDiscovery(c, chain) {
  const reasons = [chain.toolError, missingToolResults(chain) ? 'dangling tool_use' : ''].filter(Boolean);
  if (!reasons.length) return;
  report.discoveries.push({ caseId: c.id, layer: 'result', kind: 'tool_loop_issue', reasons,
    toolError: chain.toolError, toolUseCount: chain.toolUse.length, toolResultCount: chain.toolResults.length });
}

function recordDiscoveries(c, item, denied, chain) {
  promptDiscovery(c, item);
  toolsDiscovery(c, item, denied);
  resultDiscovery(c, chain);
}

function buildItem(c, hit, prep) {
  const tools = namesOf(hit.full);
  return { inject: prep.inject, hitOk: hit.ok, elapsedMs: Date.now() - prep.t0,
    chatId: prep.chatId, userId: prep.userId, bucket: c.env.bucket,
    upstreamKind: hit.full?.decision?.kind, responseText: hit.full?.responseText || '',
    prompt: promptStats(hit.full?.body), tools, toolCount: tools.length };
}

async function prepareProbeCase(c, rt, env, ctx) {
  const chatId = env.chatIds[c.id], userId = env.userIds[c.id], t = caseTag(TAG, c);
  await rt.api('/api/mock/session', { kind: c.env.kind, chatId, name: `真实探针-${c.id}` });
  env.apply({ dryRun: false });
  const cap = JSON.parse(fs.readFileSync(env.capFile, 'utf8'));
  const denied = ctx.resolvePolicy({ pool: ctx.pool, bucket: c.env.bucket, chatId, store: cap,
    personaTools: c.env.personaTools === undefined ? null : c.env.personaTools })?.deny || [];
  const since = (await agent.snapshot()).seq, t0 = Date.now();
  const inject = await rt.sendMessage({ kind: c.env.kind, chatId, text: `${t} ${c.text}`,
    userId, name: `真实探针-${c.id}` });
  return { chatId, userId, t, denied, since, t0, inject };
}

function checkProbeHit(c, item) {
  if (!item.hitOk) { report.findings.push(`${c.id}_no_response`); return false; }
  if (item.upstreamKind !== 'real') report.findings.push(`${c.id}_not_real_upstream`);
  return true;
}

async function runCase(c, rt, env, ctx) {
  const prep = await prepareProbeCase(c, rt, env, ctx);
  const hit = await agent.waitFor({ since: prep.since, match: prep.t, mainOnly: true, timeout: 90000 });
  const item = buildItem(c, hit, prep);
  report.cases[c.id] = item;
  if (!checkProbeHit(c, item)) { flush(); return; }
  const chain = await collectToolChain(prep.since, prep.t0);
  item.toolUse = chain.toolUse;
  item.toolResults = chain.toolResults;
  item.toolError = chain.toolError;
  recordDiscoveries(c, item, prep.denied, chain);
  log(`${c.id}: real=${item.upstreamKind === 'real'} ms=${item.elapsedMs} prompt=${item.prompt.totalChars} tools=${item.toolCount} toolUse=${chain.toolUse.length} toolResult=${chain.toolResults.length}`);
  flush();
}

async function checkOllama() {
  const tags = await fetch(`${REAL_BASE}/api/tags`, { signal: AbortSignal.timeout(3000) })
    .then(r => r.ok ? r.json() : null).catch(() => null);
  if (!tags) throw new Error(`Ollama 不可用: ${REAL_BASE}/api/tags`);
  report.upstreamModels = (tags.models || []).map(m => m.name);
}

async function checkLlmSpy() {
  const snap = await agent.snapshot();
  if (!snap?.llmspy?.online) throw new Error('mock-live not online');
}

function realRule(match) {
  return { when: { match },
    then: { outputMode: 'real', thinkingMs: 0, thinkingText: '', chunkDelayMs: 0, stream: true } };
}

async function saveRealScenario() {
  const rules = [
    ...CASES.map(c => realRule(caseTag(TAG, c))),
    ...EXT_CASES.map(c => realRule(extCaseTag(TAG, c))),
    ...buildExtProbeRules(TAG),
  ];
  await agent.saveScenario({
    id: 'real-probe', name: '真实小模型旁路探针（临时）', activate: true,
    ephemeral: true, ttlMs: 600000, rules,
  });
}

function scenarioAlert(item, chain) {
  return item.upstreamKind !== 'real' || Boolean(chain.toolError) || chain.toolUse.length > 2;
}

async function runScenario(s, rt, env) {
  const chatId = env.chatIds[s.id], userId = env.userIds[s.id], t = scenarioTag(TAG, s);
  await rt.api('/api/mock/session', { kind: s.env.kind, chatId, name: `探针-${s.id}` });
  env.apply({ dryRun: false });
  const since = (await agent.snapshot()).seq, t0 = Date.now();
  await rt.sendMessage({ kind: s.env.kind, chatId, text: `${t} ${s.text}`, userId, name: `探针-${s.id}` });
  const hit = await agent.waitFor({ since, match: t, mainOnly: true, timeout: 90000 });
  const chain = await collectToolChain(since, t0);
  const item = { hitOk: hit.ok, elapsedMs: Date.now() - t0, chatId, userId,
    upstreamKind: hit.full?.decision?.kind, responseText: hit.full?.responseText || '',
    tools: namesOf(hit.full), toolUse: chain.toolUse, toolResults: chain.toolResults, toolError: chain.toolError };
  report.scenarios[s.id] = item;
  if (scenarioAlert(item, chain)) {
    report.discoveries.push({ caseId: s.id, layer: s.category, kind: 'probe_scenario',
      toolUseCount: chain.toolUse.length, toolResultCount: chain.toolResults.length,
      toolError: chain.toolError, upstreamKind: item.upstreamKind });
  }
  log(`${s.id}: real=${item.upstreamKind === 'real'} ms=${item.elapsedMs} toolUse=${chain.toolUse.length} toolResult=${chain.toolResults.length}`);
  flush();
}

async function runProbe() {
  let rt = null, env = null;
  try {
    await checkOllama();
    await checkLlmSpy();
    await saveRealScenario();
    rt = await startChainRuntime({
      prefix: 'v040-real-', log, extIds: ['demo-ext'], apiPort: EXT_API_PORT,
      preStart: ({ data }) => {
        env = createMatrixEnv({ dataDir: data, cases: [...CASES, ...EXT_CASES, ...PROBE_SCENARIOS],
          tag: TAG, owners: readHostToken().owners });
        env.apply({ dryRun: false });
      },
    });
    const { resolvePolicy } = await import(pathToFileURL(path.join(DSH_ROOT, 'src', 'capabilities.js')).href);
    const ctx = { pool: rt.manifest.names || [], resolvePolicy };
    for (const c of [...CASES, ...EXT_CASES]) await runCase(c, rt, env, ctx);
    for (const s of PROBE_SCENARIOS) await runScenario(s, rt, env);
    report.ok = report.findings.length === 0;
    flush();
    console.log(JSON.stringify({ ok: report.ok, findings: report.findings,
      discoveries: report.discoveries.length, cases: Object.keys(report.cases).length, report: OUT }, null, 2));
  } catch (e) {
    report.findings.push('exception: ' + e.message);
    flush();
    console.error('REAL-PROBE ERROR:', e.stack || e.message);
    process.exitCode = 1;
  } finally {
    if (env) env.restore();
    await agent.activateScenario(null).catch(() => {});
    if (rt) await rt.stop();
  }
}
runProbe();
