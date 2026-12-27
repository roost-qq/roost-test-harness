#!/usr/bin/env node
/**
 * 三层确定性矩阵（提示词 / 权限·环境→实发工具 / 工具调用结果与副作用）。
 *
 * 运行：node --import <tsx> mock-live/v040/prompt-tool-result-matrix.mjs
 * 由 run-suite.mjs --matrix 调用；只读四仓源码，所有环境写入隔离沙箱。
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import * as agent from '../agent-client.mjs';
import { REPORTS, DSH_ROOT, makeReport, flushReport, check, stage } from './common.mjs';
import { CASES, caseTag, buildScenarioRules } from './matrix-cases.mjs';
import { createMatrixEnv } from './sandbox-env.mjs';
import { startChainRuntime, readHostToken } from './chain-runtime.mjs';
import { checkPrompt, checkTools, scanToolLoop } from './matrix-assert.mjs';

const TAG = `MATRIX-${Date.now()}`;
const OUT = process.env.CHAIN_OUT || path.join(REPORTS, 'prompt-tool-result-matrix.json');
const SNAP_DIR = path.join(REPORTS, 'prompt-snapshots');
const log = stage('matrix');
const report = makeReport('prompt-tool-result-matrix', { tag: TAG, discoveries: [] });
const flush = () => flushReport(report, OUT);
const stepName = (id, name) => `${id}_${name}`;
const caseLabel = (c, prefix) => `${prefix}-${c.id}`;
const mainWait = (since, match, timeout) => agent.waitFor({ since, match, mainOnly: true, timeout });
const loadResolvePolicy = async () =>
  (await import(pathToFileURL(path.join(DSH_ROOT, 'src', 'capabilities.js')).href)).resolvePolicy;

async function countOutbound(rt) {
  const messages = (await rt.api('/api/sandbox/messages'))?.messages || [];
  return messages.filter(m => m.direction === 'out').length;
}

function convergenceOk(conv, caseObj) {
  return conv.ok && String(conv.full?.responseText || '').includes('CONVERGED') && caseObj.result?.idAligned;
}

async function checkConvergence(c, since, caseObj) {
  const conv = await mainWait(since, 'CONVERGED', 15000);
  caseObj.convergence = conv.ok ? { seq: conv.full?.seq, responseText: conv.full?.responseText } : null;
  check(report, stepName(c.id, 'convergence'), convergenceOk(conv, caseObj),
    `conv=${conv.ok}, idAligned=${caseObj.result?.idAligned}`);
}

async function checkOutbound(c, rt, outBefore, caseObj) {
  await new Promise(r => setTimeout(r, 600));
  const outAfter = await countOutbound(rt);
  caseObj.outboundDelta = outAfter - outBefore;
  check(report, `${c.id}_no_outbound`, outAfter === outBefore, `out ${outBefore} -> ${outAfter}`);
}

function predictedDenied(env, c, pool, resolvePolicy) {
  const cap = JSON.parse(fs.readFileSync(env.capFile, 'utf8'));
  const p = resolvePolicy({ pool, bucket: c.env.bucket, chatId: env.chatIds[c.id], store: cap,
    personaTools: c.env.personaTools === undefined ? null : c.env.personaTools });
  return p?.deny || [];
}

async function prepareCase(c, rt, env, runCtx) {
  const chatId = env.chatIds[c.id], userId = env.userIds[c.id], t = caseTag(TAG, c);
  await rt.api('/api/mock/session', { kind: c.env.kind, chatId, name: caseLabel(c, '矩阵') });
  env.apply({ dryRun: runCtx.dryRun });
  const capStore = await rt.dshFetch('/quick', { op: 'capabilities.get', viaExt: '@panel' });
  const denied = predictedDenied(env, c, runCtx.pool, runCtx.resolvePolicy);
  log(`${c.id}: chat=${chatId} user=${userId} predictedDenied=${denied.length} capStoreEnabled=${capStore?.enabled}`);
  return { chatId, userId, t, denied, capStoreEnabled: capStore?.enabled,
    since: (await agent.snapshot()).seq, outBefore: await countOutbound(rt) };
}

function assertTextResponse(c, hit, t) {
  const ok = String(hit.full?.responseText || '').includes(`${t}-${c.expectedText}`);
  check(report, `${c.id}_response`, ok, String(hit.full?.responseText || '').slice(0, 80));
}

async function assertCaseResult(c, hit, caseObj, info) {
  const { ctx, since, outBefore, rt } = info;
  checkPrompt(ctx, c, hit.full);
  checkTools(ctx, c, hit.full, caseObj.denied);
  if (c.result.mode === 'tool') {
    await scanToolLoop(ctx, since, c.result.tool, caseObj);
    await checkConvergence(c, since, caseObj);
  } else {
    assertTextResponse(c, hit, caseObj.t);
  }
  if (c.result.expectNoOutbound) await checkOutbound(c, rt, outBefore, caseObj);
}

async function runCase(c, rt, env, runCtx) {
  const prep = await prepareCase(c, rt, env, runCtx);
  const inject = await rt.sendMessage({ kind: c.env.kind, chatId: prep.chatId,
    text: `${prep.t} ${c.text}`, userId: prep.userId, name: caseLabel(c, '矩阵') });
  const hit = await mainWait(prep.since, prep.t, 20000);
  const caseObj = { inject, hitOk: hit.ok, seq: hit.full?.seq, requestKind: hit.full?.requestKind,
    chatId: prep.chatId, userId: prep.userId, bucket: c.env.bucket, dryRun: runCtx.dryRun,
    capStoreEnabled: prep.capStoreEnabled, denied: prep.denied, t: prep.t };
  report.cases[c.id] = caseObj;
  check(report, `${c.id}_request_hit`, hit.ok, `seq=${hit.full?.seq}, kind=${hit.full?.requestKind}`);
  if (!hit.ok) { flush(); return; }
  const ctx = { report, agent, stepPrefix: c.id, snapDir: SNAP_DIR, tag: TAG };
  await assertCaseResult(c, hit, caseObj, { ctx, since: prep.since, outBefore: prep.outBefore, rt });
  flush();
}

async function recordCapLogs(rt) {
  const logs = (await rt.dshFetch('/logs?limit=300'))?.entries || [];
  return logs.filter(x => /能力页|只能聊天|restrict/i.test(String(x.text || x.message || '')))
    .slice(-10).map(x => `[${x.level}] ${String(x.text || x.message || '').slice(0, 220)}`);
}

async function startMatrixRuntime(cases, dryRun) {
  let env = null;
  const rt = await startChainRuntime({
    prefix: `v040-matrix-${dryRun ? 'dry-' : ''}`, log,
    preStart: ({ data }) => {
      env = createMatrixEnv({ dataDir: data, cases, tag: TAG, owners: readHostToken().owners });
      env.apply({ dryRun });
    },
  });
  return { rt, env };
}

async function runRound(cases, dryRun, resolvePolicy) {
  let rt = null, env = null;
  try {
    const started = await startMatrixRuntime(cases, dryRun);
    rt = started.rt; env = started.env;
    report.host = { sandbox: rt.sandbox, owners: rt.hostCfg.owners, manifestCount: rt.manifest.count, dryRun,
      kernelMode: rt.kernelMode, apiPort: rt.apiPort };
    const status = await rt.dshFetch('/status');
    log(`host status: capabilitiesEnabled=${status?.capabilitiesEnabled}`);
    const runCtx = { pool: rt.manifest.names || [], resolvePolicy, dryRun };
    for (const c of cases) await runCase(c, rt, env, runCtx);
    report.capLogs = await recordCapLogs(rt);
  } finally {
    if (env) env.restore();
    if (rt) await rt.stop();
  }
}

async function main() {
  try {
    const snap = await agent.snapshot();
    if (!snap?.llmspy?.online) throw new Error('mock-live not online');
    await agent.saveScenario({
      id: 'matrix-v040', name: '三层可测性矩阵（临时）', activate: true,
      ephemeral: true, ttlMs: 600000, rules: buildScenarioRules(TAG, CASES),
    });
    const resolvePolicy = await loadResolvePolicy();
    await runRound(CASES.filter(c => !c.env.dryRun), false, resolvePolicy);
    await runRound(CASES.filter(c => c.env.dryRun), true, resolvePolicy);
    report.ok = report.findings.length === 0;
    flush();
    console.log(JSON.stringify({ ok: report.ok, findings: report.findings, discoveries: report.discoveries.length,
      cases: Object.keys(report.cases).length, report: OUT }, null, 2));
  } catch (e) {
    report.findings.push('exception: ' + e.message);
    flush();
    console.error('MATRIX ERROR:', e.stack || e.message);
    process.exitCode = 1;
  } finally {
    await agent.activateScenario(null).catch(() => {});
  }
}
main();
