#!/usr/bin/env node
/**
 * 框架「测试会话」→ roost-host/1 → dsh-roost 宿主 → 本地模拟 AI 全链路验证。
 *
 * 前置：
 *   1) mock-live 常驻服务在线（18090/18100/18080）
 *   2) 框架 mock 实例：ROOST_WEBUI_PORT=15299 node src/main.js --mock --serve --no-open
 *   3) douluo/dsh-roost 已 sync 到 fixture/kernel-root
 *
 * 覆盖三层：
 *   L1 框架测试会话（群/私聊注册 + /api/mock/message 注入 + 账本留痕）
 *   L2 宿主协议投递（SSE message 事件 → decider → merger → 46 宿主工具声明）
 *   L3 模型与工具闭环（roost-test-model、真实 qq_group_info tool_result、私聊回复）
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import * as agent from './agent-client.mjs';
import { HARNESS, DESKTOP_EXE, PLAYWRIGHT, NODE, prepareFixtureHome, ensureKernelDsh } from './fixture.mjs';

const require = createRequire(import.meta.url);
const { _electron } = require(PLAYWRIGHT);
const FRAMEWORK = (process.env.FRAMEWORK_UI_URL || 'http://127.0.0.1:15299').replace(/\/+$/, '');
const FRAMEWORK_ROOT = path.join(HARNESS, '..', 'douluo', 'bot');
const TAG = `CHAINT-${Date.now()}`;
const SHORT = TAG.slice(-6);
const fixtureHome = path.join(HARNESS, 'fixture', `framework-chain-${Date.now()}`);
const outFile = process.env.CHAIN_OUT
  ? path.resolve(process.env.CHAIN_OUT)
  : path.join(HARNESS, 'reports', 'framework-host-chain.json');
const REVIEW_ON = process.env.CHAIN_REVIEW === 'on';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stage = (m) => process.stderr.write(`[framework-chain ${new Date().toISOString().slice(11, 19)}] ${m}\n`);
const report = {
  ok: false, tag: TAG, startedAt: new Date().toISOString(),
    steps: [], findings: [], cases: {}, ledger: {}, hostStatus: null,
    kernel: null,
};
function flush() {
  report.finishedAt = new Date().toISOString();
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, JSON.stringify(report, null, 2), 'utf8');
}
function check(name, ok, detail) {
  if (!ok) report.findings.push(name);
  report.steps.push(`${ok ? 'PASS' : 'FAIL'} ${name}`);
  stage(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
  flush();
  return ok;
}

function readHostToken() {
  const cfg = JSON.parse(fs.readFileSync(path.join(FRAMEWORK_ROOT, 'config', 'bots', 'main.json'), 'utf8'));
  if (!cfg.host?.token) throw new Error('framework host token missing');
  return { token: cfg.host.token, url: `http://127.0.0.1:${process.env.FRAMEWORK_HOST_PORT || cfg.host.port || 6807}` };
}
function readManifest() {
  const out = execFileSync(NODE, [path.join(HARNESS, 'harness.js'), 'tools'], {
    encoding: 'utf8',
    env: { ...process.env, DSH_ROOST_DIR: path.join(HARNESS, 'fixture', 'kernel-root', 'node_modules', 'dsh-roost') },
  });
  return JSON.parse(out);
}

const kernelInfo = ensureKernelDsh();
const { env } = prepareFixtureHome(fixtureHome);
report.kernel = kernelInfo;
const hostCfg = readHostToken();
const manifest = readManifest();
const CONDITIONAL_TOOLS = new Set([
  'qq_who', 'persona_view_reference_images', 'ext_memory_search', 'ext_memory_note', 'bg_list', 'bg_cancel',
]);
const roostConfig = JSON.stringify({
  roostHost: { enabled: true, url: hostCfg.url, token: hostCfg.token, transport: 'sse', autoStart: false },
  /**
   * 测试底座绕开：最新开发版内核的 tools 服务缺 schemas()，默认 review 会把每条
   * QQ 宿主回复误判成 model_error 拦下（见交接文档 dsh-roost P0）。这里关掉审核
   * 以验证「框架测试会话 → 宿主 → 模型 → 出站回写」整条链路。
   */
  ...(REVIEW_ON ? {} : { review: { enabled: false } }),
}, null, 2);
// DSH 桌面端会把数据根覆盖为 <DSH_HOME>/data/dsh-roost（ports.json 所在处），两处都写
for (const rel of ['data/dsh-roost', 'roost-data']) {
  const dir = path.join(fixtureHome, rel);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'config.json'), roostConfig, 'utf8');
}

const G1 = `chain-g1-${SHORT}`;
const G2 = `chain-g2-${SHORT}`;
const C1 = `chain-c1-${SHORT}`;
const SESSIONS = [
  { kind: 'group', chatId: G1, name: '宿主协议·群文本' },
  { kind: 'group', chatId: G2, name: '宿主协议·群工具' },
  { kind: 'c2c', chatId: C1, name: '宿主协议·私聊' },
];

async function api(p, body) {
  const r = await fetch(FRAMEWORK + p, {
    method: body ? 'POST' : 'GET',
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(5000),
  });
  return await r.json();
}
const sendMessage = (kind, chatId, text, userId) => api('/api/mock/message', {
  kind,
  groupId: kind === 'group' ? chatId : '',
  userId: kind === 'group' ? (userId || 'test-user-1') : chatId,
  name: SESSIONS.find(s => s.chatId === chatId)?.name || '测试会话',
  text,
});
const namesOf = (full) => (full?.body?.tools || [])
  .map((t) => t.name || t.function?.name).filter(Boolean);

let desktop = null;
async function main() {
  try {
    const snap = await agent.snapshot();
    if (!snap.llmspy.online) throw new Error('mock-live not online');

    // 1) 框架侧：建测试会话（与消息页 UI 共用一份注册表）
    for (const s of SESSIONS) {
      const r = await api('/api/mock/session', s);
      if (!r?.ok) throw new Error('create mock session failed: ' + JSON.stringify(r));
    }
    const ledgerBefore = await api('/api/ledger/stats?fast=1');
    report.ledger.before = ledgerBefore.byChat || [];
    stage(`created ${SESSIONS.length} framework test sessions`);

    // 2) 拉起 DSH 桌面，等它连上框架宿主协议
    desktop = await _electron.launch({
      executablePath: DESKTOP_EXE, cwd: path.dirname(DESKTOP_EXE), env, args: [],
      chromiumSandbox: true, timeout: 45000,
    });
    desktop.process()?.stdout?.on('data', (d) => {
      const s = String(d).trim();
      if (/外接消息不接|roost-host|UNSUPPORTED_REASONING/i.test(s)) stage('dsh: ' + s.slice(0, 400));
    });
    let page = null;
    const wDeadline = Date.now() + 60000;
    while (Date.now() < wDeadline) {
      page = desktop.windows().find((w) => w.url().startsWith('dsh-app://app/'));
      if (page) break;
      await sleep(200);
    }
    if (!page) throw new Error('DSH app window timeout');
    const dshFetch = (urlPath) => page.evaluate(async (p) => {
      const r = await fetch(p, { headers: { Accept: 'application/json' } });
      return await r.json();
    }, urlPath).catch((e) => ({ error: e.message }));

    let connections = 0;
    const cDeadline = Date.now() + 50000;
    while (Date.now() < cDeadline) {
      const st = await api('/api/status');
      connections = Number(st?.host?.connections || 0);
      if (connections > 0) break;
      await sleep(500);
    }
    check('host_connected', connections > 0, `connections=${connections}`);
    if (!connections) throw new Error('dsh-roost did not connect to framework host protocol');

    await agent.saveScenario({
      id: 'framework-chain', name: '框架测试会话链路（临时）', activate: true,
      ephemeral: true, ttlMs: 600000,
      rules: [
        { when: { match: `${TAG}-HELLO` },
          then: { outputMode: 'text', useCustom: true, customText: `${TAG}-HELLO-OK`,
            thinkingMs: 50, thinkingText: '模拟思考：解析群聊意图……', chunkDelayMs: 5, stream: true } },
        { when: { match: `${TAG}-C2C` },
          then: { outputMode: 'text', useCustom: true, customText: `${TAG}-C2C-OK`,
            thinkingMs: 50, thinkingText: '模拟思考：解析私聊意图……', chunkDelayMs: 5, stream: true } },
        /**
         * afterTool 排在 TOOL 之前：DSH 的 OpenAI 协议 tool_result 形态让 hasToolResult
         * 检测不到，但 afterTool 的 turn > toolTurn 能准确区分「工具调用轮」与「收敛轮」。
         */
        { when: { afterTool: true },
          then: { outputMode: 'text', useCustom: true, customText: `${TAG}-CONVERGED`,
            thinkingMs: 50, thinkingText: '', chunkDelayMs: 5, stream: true } },
        { when: { match: `${TAG}-TOOL`, afterTool: false },
          then: { outputMode: 'tool', toolSteps: [{ tool: 'qq_group_info', arguments: {} }],
            thinkingMs: 50, thinkingText: '模拟思考：查询群信息……', chunkDelayMs: 5, stream: true } },
      ],
    });

    /* ---------- 用例 1：群聊文本 → 46 宿主工具声明 ---------- */
    const since1 = (await agent.snapshot()).seq;
    const inject1 = await sendMessage('group', G1, `${TAG}-HELLO 你好`);
    const hit1 = await agent.waitFor({ since: since1, match: `${TAG}-HELLO`, mainOnly: true, timeout: 15000 });
    if (!hit1.ok) {
      stage('decisions: ' + JSON.stringify(await dshFetch('/roost/api/group/decisions?limit=10')).slice(0, 1200));
      stage('roost-status: ' + JSON.stringify(await dshFetch('/roost/api/status')).slice(0, 1200));
    }
    const tools1 = namesOf(hit1.full);
    const missing = manifest.names.filter(t => !tools1.includes(t));
    const unexpectedMissing = missing.filter(t => !CONDITIONAL_TOOLS.has(t));
    report.cases.groupText = {
      inject: inject1, ok: hit1.ok, seq: hit1.full?.seq,
      model: hit1.full?.body?.model, protocol: hit1.full?.protocol,
      requestKind: hit1.full?.requestKind, toolCount: tools1.length,
      manifestCount: manifest.count, missingTools: missing,
      conditionalTools: [...CONDITIONAL_TOOLS], unexpectedMissing,
      responseText: hit1.full?.responseText, resolution: hit1.item?.resolution,
    };
    check('group_text_model', hit1.ok && hit1.full?.body?.model === 'roost-test-model',
      `model=${hit1.full?.body?.model}`);
    check('group_text_46_host_tools', unexpectedMissing.length === 0 && tools1.includes('qq_mute'),
      `declared=${tools1.length}/${manifest.count}, conditionalAbsent=${missing.length}`);
    check('group_text_response', String(hit1.full?.responseText || '').includes(`${TAG}-HELLO-OK`),
      String(hit1.full?.responseText || '').slice(0, 60));
    flush();

    /* ---------- 用例 2：群聊工具调用 → 真实 tool_result → 收敛 ---------- */
    const since2 = (await agent.snapshot()).seq;
    const inject2 = await sendMessage('group', G2, `${TAG}-TOOL 查下群信息`);
    const hit2 = await agent.waitFor({ since: since2, match: `${TAG}-TOOL`,
      tool: 'qq_group_info', mainOnly: true, timeout: 15000 });
    const decisionTools = hit2.full?.decision?.tools || hit2.item?.decision?.tools || [];
    report.cases.groupTool = { inject: inject2, ok: hit2.ok, seq: hit2.full?.seq,
      decisionTools, toolCount: hit2.item?.toolCount };
    check('group_tool_use_emitted', hit2.ok && decisionTools.includes('qq_group_info'),
      `decisionTools=${JSON.stringify(decisionTools)}`);

    let toolError = null;
    let toolResultHit = null;
    const scanDeadline = Date.now() + 15000;
    while (Date.now() < scanDeadline) {
      const list = await agent.getSeen(80);
      const main = (list.items || []).filter(x => (x.seq || 0) > since2 && x.requestKind === 'main');
      for (const it of main) {
        if (it.toolError) toolError = it.toolError;
        const full = await agent.getDetail(it.id);
        const msgs = full?.body?.messages || [];
        const hasResult = msgs.some(m => m?.role === 'tool' || m?.tool_call_id
          || (Array.isArray(m?.content) && m.content.some(b => b?.type === 'tool_result')));
        if (hasResult && !toolResultHit) toolResultHit = { seq: it.seq, id: it.id };
      }
      if (toolResultHit && toolError) break;
      await sleep(250);
    }
    report.cases.groupTool.toolResult = toolResultHit;
    report.cases.groupTool.toolError = toolError;
    check('group_tool_result_no_error', Boolean(toolResultHit) && !toolError,
      `result=${Boolean(toolResultHit)}, error=${String(toolError || '').slice(0, 120)}`);

    const conv = await agent.waitFor({ since: since2, match: 'CONVERGED',
      mainOnly: true, timeout: 12000 });
    report.cases.groupTool.convergence = conv.ok ? {
      seq: conv.full?.seq, responseText: conv.full?.responseText } : null;
    check('group_tool_convergence', conv.ok
      && String(conv.full?.responseText || '').includes(`${TAG}-CONVERGED`),
      String(conv.full?.responseText || '').slice(0, 60));
    flush();

    /* ---------- 用例 3：私聊测试会话 → 宿主直回 ---------- */
    const since3 = (await agent.snapshot()).seq;
    const inject3 = await sendMessage('c2c', C1, `${TAG}-C2C 在吗`);
    const hit3 = await agent.waitFor({ since: since3, match: `${TAG}-C2C`, mainOnly: true, timeout: 15000 });
    const tools3 = namesOf(hit3.full);
    const c2cMissing = manifest.names.filter(t => !tools3.includes(t));
    report.cases.c2c = {
      inject: inject3, ok: hit3.ok, seq: hit3.full?.seq,
      model: hit3.full?.body?.model, toolCount: tools3.length,
      missingTools: c2cMissing,
      unexpectedMissing: c2cMissing.filter(t => !CONDITIONAL_TOOLS.has(t)),
      responseText: hit3.full?.responseText,
    };
    check('c2c_reply_and_tools', hit3.ok
      && String(hit3.full?.responseText || '').includes(`${TAG}-C2C-OK`)
      && report.cases.c2c.unexpectedMissing.length === 0,
      `response=${String(hit3.full?.responseText || '').slice(0, 60)}, tools=${tools3.length}`);
    flush();

    /* ---------- 账本与宿主状态取证 ---------- */
    await sleep(1500);
    const ledgerAfter = await api('/api/ledger/stats?fast=1');
    report.ledger.after = ledgerAfter.byChat || [];
    for (const s of SESSIONS) {
      const before = Number((report.ledger.before.find(x => x.chatId === s.chatId)?.rows) || 0);
      const after = Number((report.ledger.after.find(x => x.chatId === s.chatId)?.rows) || 0);
      check(`ledger_${s.kind}_${s.chatId}`, after >= before + 2, `${before} -> ${after}`);
    }
    report.hostStatus = await dshFetch('/roost/api/status');
    report.dshLogs = await dshFetch('/roost/api/logs?limit=300');
    report.frameworkHostStatus = (await api('/api/status'))?.host || null;
    report.sandboxMessages = (await api('/api/sandbox/messages'))?.messages?.slice(-30) || [];
    for (const e of (report.dshLogs?.entries || []).slice(-25)) {
      stage(`dsh-log [${e.level}] ${String(e.text || e.message || '').slice(0, 200)}`);
    }
    report.ok = report.findings.length === 0;
    flush();
    console.log(JSON.stringify({
      ok: report.ok, findings: report.findings,
      cases: {
        groupText: { model: report.cases.groupText.model,
          toolCount: report.cases.groupText.toolCount,
          manifestCount: report.cases.groupText.manifestCount },
        groupTool: { toolError: report.cases.groupTool.toolError,
          toolResult: Boolean(report.cases.groupTool.toolResult),
          convergence: report.cases.groupTool.convergence?.responseText },
        c2c: { responseText: report.cases.c2c.responseText,
          toolCount: report.cases.c2c.toolCount },
      },
      report: outFile,
    }, null, 2));
  } catch (e) {
    report.findings.push('exception: ' + e.message);
    flush();
    console.error('CHAIN ERROR:', e.stack || e.message);
    process.exitCode = 1;
  } finally {
    if (desktop) await Promise.race([desktop.close().catch(() => {}), sleep(5000)]);
    await agent.activateScenario(null).catch(() => {});
  }
}
main();
