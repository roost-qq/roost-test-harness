#!/usr/bin/env node
/**
 * dsh 扩展三层矩阵（提示词 / 扩展工具下发与权限 / 扩展 tool_result 链）+ 装卸工具集 diff。
 * 由 run-suite.mjs --matrix 调用；隔离沙箱装 demo-ext，不改四仓源码。
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import * as agent from '../agent-client.mjs';
import { REPORTS, DSH_ROOT, makeReport, flushReport, check, stage } from './common.mjs';
import { EXT_CASES, EXT_TOOLS, caseTag, buildExtScenarioRules } from './ext-cases.mjs';
import { createMatrixEnv } from './sandbox-env.mjs';
import { startChainRuntime, readHostToken } from './chain-runtime.mjs';
import { EXT_API_PORT } from './ext-provision.mjs';
import { checkPrompt, checkTools, scanToolLoop, namesOf } from './matrix-assert.mjs';

const TAG = `EXTM-${Date.now()}`;
const OUT = process.env.CHAIN_OUT || path.join(REPORTS, 'ext-tool-matrix.json');
const SNAP_DIR = path.join(REPORTS, 'prompt-snapshots');
const log = stage('ext-matrix');
const report = makeReport('ext-tool-matrix', { tag: TAG, discoveries: [] });
const flush = () => flushReport(report, OUT);
const stepName = (id, name) => `${id}_${name}`;
const outCountOf = (messages) => messages.filter(m => m.direction === 'out').length;
const isConv = (text) => String(text || '').includes('CONVERGED');
const loadResolvePolicy = async () =>
  (await import(pathToFileURL(path.join(DSH_ROOT, 'src', 'capabilities.js')).href)).resolvePolicy;

async function countOutbound(rt) {
  const messages = (await rt.api('/api/sandbox/messages'))?.messages || [];
  return outCountOf(messages);
}

async function checkOutbound(c, rt, outBefore, caseObj) {
  await new Promise(r => setTimeout(r, 600));
  const outAfter = await countOutbound(rt);
  caseObj.outboundDelta = outAfter - outBefore;
  check(report, stepName(c.id, 'no_outbound'), outAfter === outBefore, `out ${outBefore} -> ${outAfter}`);
}

function convergenceOk(conv, caseObj) {
  return conv.ok && isConv(conv.full?.responseText) && caseObj.result?.idAligned;
}

async function checkConvergence(c, since, caseObj) {
  const conv = await agent.waitFor({ since, match: 'CONVERGED', mainOnly: true, timeout: 15000 });
  caseObj.convergence = conv.ok ? { seq: conv.full?.seq, responseText: conv.full?.responseText } : null;
  check(report, stepName(c.id, 'convergence'), convergenceOk(conv, caseObj),
    `conv=${conv.ok}, idAligned=${caseObj.result?.idAligned}`);
}

function deniedOf(c, env, hit, resolvePolicy) {
  const cap = JSON.parse(fs.readFileSync(env.capFile, 'utf8'));
  return resolvePolicy({ pool: namesOf(hit.full), bucket: c.env.bucket, chatId: env.chatIds[c.id], store: cap,
    personaTools: c.env.personaTools === undefined ? null : c.env.personaTools })?.deny || [];
}

function assertTextResponse(c, hit, t) {
  const ok = String(hit.full?.responseText || '').includes(`${t}-${c.expectedText}`);
  check(report, stepName(c.id, 'response'), ok, String(hit.full?.responseText || '').slice(0, 80));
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
  const chatId = env.chatIds[c.id], userId = env.userIds[c.id], t = caseTag(TAG, c);
  await rt.api('/api/mock/session', { kind: c.env.kind, chatId, name: `扩展矩阵-${c.id}` });
  env.apply({ dryRun: runCtx.dryRun });
  const since = (await agent.snapshot()).seq;
  const outBefore = await countOutbound(rt);
  const inject = await rt.sendMessage({ kind: c.env.kind, chatId, text: `${t} ${c.text}`,
    userId, name: `扩展矩阵-${c.id}` });
  const hit = await agent.waitFor({ since, match: t, mainOnly: true, timeout: 20000 });
  const caseObj = { inject, hitOk: hit.ok, seq: hit.full?.seq, requestKind: hit.full?.requestKind,
    chatId, userId, bucket: c.env.bucket, dryRun: runCtx.dryRun, t };
  report.cases[c.id] = caseObj;
  check(report, stepName(c.id, 'request_hit'), hit.ok, `seq=${hit.full?.seq}, kind=${hit.full?.requestKind}`);
  if (!hit.ok) { flush(); return; }
  caseObj.sentTools = namesOf(hit.full);
  if (!runCtx.withExt) { flush(); return caseObj; }
  caseObj.denied = deniedOf(c, env, hit, runCtx.resolvePolicy);
  const ctx = { report, agent, stepPrefix: c.id, snapDir: SNAP_DIR, tag: TAG };
  await assertCaseResult(c, hit, caseObj, { ctx, since, outBefore, rt });
  flush();
  return caseObj;
}

async function startExtRuntime(cases, dryRun, withExt) {
  let env = null;
  const rt = await startChainRuntime({
    prefix: `v040-ext-${withExt ? 'on' : 'off'}-${dryRun ? 'dry-' : ''}`, log,
    extIds: withExt ? ['demo-ext'] : [], apiPort: withExt ? EXT_API_PORT : 0,
    preStart: ({ data }) => {
      env = createMatrixEnv({ dataDir: data, cases, tag: TAG, owners: readHostToken().owners });
      env.apply({ dryRun });
    },
  });
  return { rt, env };
}

async function runRound(cases, dryRun, withExt, resolvePolicy) {
  let rt = null, env = null;
  const out = [];
  try {
    const started = await startExtRuntime(cases, dryRun, withExt);
    rt = started.rt; env = started.env;
    report.hosts = report.hosts || [];
    report.hosts.push({ sandbox: rt.sandbox, withExt, dryRun });
    const runCtx = { pool: rt.manifest.names || [], resolvePolicy, dryRun, withExt };
    for (const c of cases) out.push(await runCase(c, rt, env, runCtx));
  } finally {
    if (env) env.restore();
    if (rt) await rt.stop();
  }
  return out;
}

function assertExtDiff(baseTools) {
  const withExt = report.cases['ext-owner-tools']?.sentTools || [];
  const base = new Set(baseTools || []);
  const added = withExt.filter(n => !base.has(n));
  const missing = EXT_TOOLS.filter(n => !withExt.includes(n));
  const c2c = (report.cases['ext-c2c-dryrun']?.sentTools || []).filter(n => EXT_TOOLS.includes(n));
  report.extDiff = { baseCount: base.size, withExtCount: withExt.length,
    added, missing, c2cExtTools: c2c };
  check(report, 'ext_tools_diff', missing.length === 0,
    `base=${base.size}, withExt=${withExt.length}, added=${added.length}, missing=${missing.join(',') || 'none'}`);
}

async function runAllRounds(resolvePolicy) {
  const [baseline] = await runRound([EXT_CASES[0]], false, false, resolvePolicy);
  await runRound(EXT_CASES.filter(c => !c.env.dryRun), false, true, resolvePolicy);
  await runRound(EXT_CASES.filter(c => c.env.dryRun), true, true, resolvePolicy);
  assertExtDiff(baseline?.sentTools || []);
}

async function main() {
  try {
    const snap = await agent.snapshot();
    if (!snap?.llmspy?.online) throw new Error('mock-live not online');
    await agent.saveScenario({
      id: 'ext-matrix-v040', name: '扩展三层矩阵（临时）', activate: true,
      ephemeral: true, ttlMs: 600000, rules: buildExtScenarioRules(TAG, EXT_CASES),
    });
    await runAllRounds(await loadResolvePolicy());
    report.ok = report.findings.length === 0;
    flush();
    console.log(JSON.stringify({ ok: report.ok, findings: report.findings,
      discoveries: report.discoveries.length, cases: Object.keys(report.cases).length,
      extDiff: report.extDiff, report: OUT }, null, 2));
  } catch (e) {
    report.findings.push('exception: ' + e.message);
    flush();
    console.error('EXT-MATRIX ERROR:', e.stack || e.message);
    process.exitCode = 1;
  } finally {
    await agent.activateScenario(null).catch(() => {});
  }
}
main();
