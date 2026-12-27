#!/usr/bin/env node
/**
 * dsh-roost 全功能 / 全链路测试（本地模拟 AI，无真实模型与真实 QQ 账号）
 *   1) 静态契约：kernel 同步 + 46 工具清单 + 6 dshPresets
 *   2) 协议矩阵：Anthropic/OpenAI 流式与非流式、thinking、工具、并行、400/429/500、
 *      结构化 JSON、空回复、断连、per-request 覆盖、scenario/queue
 *   3) 真实打包版 Electron + 最新开发版内核全链路：9 组场景经输入框触发，
 *      使用会话实际声明的安全只读工具，收集 LLMSpy/seen/宿主端口/页面渲染/截图证据
 *
 * 稳健性：阶段日志 + 增量落盘 + 短超时 + 错误类计数断言 + TTL 剧本 + 退出清理。
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import * as agent from './agent-client.mjs';
import {
  HARNESS, KERNEL_ROOT, DESKTOP_EXE, PLAYWRIGHT, NODE,
  assertMockModel, ensureKernelDsh,
} from './fixture.mjs';
import { prepareV040GuiFixture } from './v040/gui-fixture.mjs';
import { killElectronTree } from './v040/common.mjs';

const require = createRequire(import.meta.url);
const { _electron } = require(PLAYWRIGHT);

const SCENARIO_ID = 'dsh-full-chain';
const TAG = `FULL-${Date.now()}`;
const fixtureHome = path.join(HARNESS, 'fixture', `full-chain-home-${Date.now()}`);
const outFile = path.join(HARNESS, 'reports', 'dsh-full-chain.json');
const report = {
  ok: false, tag: TAG, startedAt: new Date().toISOString(),
  kernel: null, manifest: null, protocolCases: [], uiCases: [],
  hostApi: [], evidence: {}, findings: [], steps: [],
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
const stage = msg => process.stderr.write(`[full-chain ${new Date().toISOString().slice(11, 19)}] ${msg}\n`);
function flush() {
  report.finishedAt = new Date().toISOString();
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, JSON.stringify(report, null, 2), 'utf8');
}
function check(name, ok, detail, bucket = report.protocolCases) {
  bucket.push({ name, ok: !!ok, detail });
  if (!ok) report.findings.push(`protocol:${name}`);
  flush();
  return ok;
}

function prepareKernelAndManifest() {
  // 默认直接把 fixture 的 dsh-roost junction 到本地源码树并增量 build-ts，不再走会覆盖 upstream 的 sync
  const info = ensureKernelDsh();
  const toolsJson = JSON.parse(execFileSync(NODE, [path.join(HARNESS, 'harness.js'), 'tools'], {
    encoding: 'utf8',
    env: { ...process.env, DSH_ROOST_DIR: process.env.DSH_ROOST_DIR || path.join(KERNEL_ROOT, 'node_modules', 'dsh-roost') },
  }));
  const pkg = JSON.parse(fs.readFileSync(path.join(KERNEL_ROOT, 'node_modules', 'dsh-roost', 'package.json'), 'utf8'));
  report.kernel = { version: pkg.version, mode: info.mode, head: info.head || null,
    branch: info.branch || null, dirtyCount: info.dirtyCount ?? null,
    sourceDir: info.sourceDir || null, kernelFiles: 0, source: info.sourceDir || info.mode };
  report.manifest = { count: toolsJson.count, names: toolsJson.names, dshPresets: toolsJson.dshPresets,
    always: toolsJson.always, groups: toolsJson.groups.map(g => ({ id: g.id, count: g.tools.length })) };
  return toolsJson;
}

/* ---------- 1) 协议矩阵 ---------- */
async function runProtocolMatrix() {
  const A = { model: 'roost-test-model', max_tokens: 512, stream: true,
    messages: [{ role: 'user', content: '协议测试' }] };
  const O = { model: 'roost-test-model', max_tokens: 512, stream: true,
    messages: [{ role: 'user', content: '协议测试' }] };

  const models = await (await fetch(agent.PROVIDER_BASE_URL + '/models')).json();
  check('models_identity', models.data?.[0]?.id === 'roost-test-model'
    && /非官方|not official/.test(JSON.stringify(models)), models.data);

  const ct = await (await fetch(agent.PROVIDER_BASE_URL + '/messages/count_tokens', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ messages: [{ role: 'user', content: '你好 hello' }] }),
  })).json();
  check('count_tokens', Number(ct.input_tokens) > 0, ct);

  const aStream = await agent.callAnthropic(A,
    { outputMode: 'text', useCustom: true, customText: 'PROTO-ANTHROPIC-STREAM',
      thinkingMs: 30, thinkingText: '模拟推理', chunkDelayMs: 1, stream: true });
  check('anthropic_stream_thinking', aStream.ok && aStream.thinking === '模拟推理'
    && aStream.text === 'PROTO-ANTHROPIC-STREAM'
    && ['message_start', 'content_block_start', 'content_block_delta', 'content_block_stop',
      'message_delta', 'message_stop'].every(t => aStream.raw.includes(`event: ${t}`)),
    { status: aStream.status, thinking: aStream.thinking, text: aStream.text,
      events: (aStream.raw.match(/^event: /gm) || []).length });

  const aTool = await agent.callAnthropic({ ...A, stream: false,
    tools: [{ name: 'qq_mute', input_schema: { type: 'object' } }] },
    { outputMode: 'tool', thinkingMs: 0, thinkingText: '',
      toolSteps: [{ parallel: true, tools: [
        { tool: 'qq_mute', arguments: { target: '20002', duration: 600 } },
        { tool: 'chat_look', arguments: {} },
      ] }] });
  check('anthropic_parallel_tools', aTool.ok && aTool.toolCalls.length === 2
    && aTool.toolCalls.map(t => t.name).join(',') === 'qq_mute,chat_look', aTool.toolCalls);

  const oStream = await agent.callOpenAI(O,
    { outputMode: 'text', useCustom: true, customText: 'PROTO-OPENAI-STREAM',
      thinkingMs: 20, thinkingText: 'OpenAI 推理', chunkDelayMs: 1, stream: true }, null);
  check('openai_stream_reasoning', oStream.ok && oStream.thinking === 'OpenAI 推理'
    && oStream.text === 'PROTO-OPENAI-STREAM' && oStream.raw.includes('data: [DONE]'),
    { status: oStream.status, thinking: oStream.thinking, text: oStream.text });

  const oTool = await agent.callOpenAI({ ...O, stream: false,
    tools: [{ type: 'function', function: { name: 'qq_mute', parameters: { type: 'object' } } }] },
    { outputMode: 'tool', thinkingMs: 0, thinkingText: '', stream: false,
      toolSteps: [{ tool: 'qq_mute', arguments: { target: '20002', duration: 600 } }] });
  check('openai_tool_calls', oTool.ok && oTool.toolCalls?.[0]?.name === 'qq_mute'
    && oTool.toolCalls[0].arguments.target === '20002', oTool.toolCalls);

  const bad = await agent.callAnthropic({ model: 'roost-test-model', messages: [] });
  check('validation_400', bad.status === 400, { status: bad.status, error: bad.data?.error });

  const e429 = await agent.callAnthropic(A, { outputMode: 'error', errorStatus: 429,
    errorMessage: '模拟限流' });
  check('error_429', e429.status === 429 && /retry-after/i.test(JSON.stringify(e429.headers)),
    { status: e429.status, headers: Object.keys(e429.headers) });
  const e500 = await agent.callOpenAI(O, { outputMode: 'error', errorStatus: 500 });
  check('error_500', e500.status === 500, { status: e500.status });

  const sJson = await agent.callAnthropic({ ...A, stream: false },
    { outputMode: 'text', useCustom: true, customText: 'plain text', structuredJson: true, thinkingMs: 0 });
  let parsed = null; try { parsed = JSON.parse(sJson.text); } catch {}
  check('structured_json', parsed && parsed.ok === true, sJson.text);
  const empty = await agent.callAnthropic({ ...A, stream: false },
    { outputMode: 'empty', thinkingMs: 0, thinkingText: '' });
  check('empty_reply', empty.ok && (empty.data?.content || [])
    .every(b => b.type !== 'text' || String(b.text || '') === ''), empty.data?.content);
  const drop = await agent.callAnthropic(A,
    { outputMode: 'text', useCustom: true, customText: 'DROP-TEST-DATA', dropStream: true,
      thinkingMs: 0, chunkDelayMs: 2, stream: true });
  check('stream_drop', drop.raw.includes('message_start'), { rawLength: drop.raw.length });

  const [x1, x2] = await Promise.all([
    agent.callAnthropic({ ...A, stream: false }, { customText: 'ISO-A', thinkingMs: 0, thinkingText: '' }),
    agent.callAnthropic({ ...A, stream: false }, { customText: 'ISO-B', thinkingMs: 0, thinkingText: '' }),
  ]);
  check('per_request_isolation', x1.text === 'ISO-A' && x2.text === 'ISO-B', [x1.text, x2.text]);

  await agent.saveScenario({ id: `${SCENARIO_ID}-proto`, activate: true, ephemeral: true, ttlMs: 600000,
    rules: [{ when: { match: 'PROTO-RULE' }, then: { customText: 'PROTO-RULE-HIT', thinkingMs: 0 } }] });
  const rHit = await agent.callAnthropic({ ...A, stream: false,
    messages: [{ role: 'user', content: 'PROTO-RULE trigger' }] });
  check('scenario_rule', rHit.text === 'PROTO-RULE-HIT', rHit.text);
  await agent.pushQueue([{ customText: 'QUEUE-1', thinkingMs: 0 },
    { customText: 'QUEUE-2', thinkingMs: 0 }], `${SCENARIO_ID}-proto`);
  const q1 = await agent.callAnthropic({ ...A, stream: false });
  const q2 = await agent.callAnthropic({ ...A, stream: false });
  check('queue_fifo', q1.text === 'QUEUE-1' && q2.text === 'QUEUE-2', [q1.text, q2.text]);
  await agent.activateScenario(null);
}

/* ---------- 2) UI 全链路场景 ---------- */
const SAFE_TOOLS = ['list_agents', 'schedule_list', 'cordis_inspect', 'job_list', 'get_goal', 'glob'];
function pickTools(declared) {
  return SAFE_TOOLS.filter(t => declared.includes(t)).slice(0, 2);
}
function buildScenarioRules(tools) {
  const [t1, t2] = [tools[0] || 'list_agents', tools[1] || tools[0] || 'list_agents'];
  const t = (ms, txt) => ({ thinkingMs: ms, thinkingText: txt, chunkDelayMs: 5, stream: true });
  return [
    { when: { match: `${TAG}-T1`, afterTool: false },
      then: { outputMode: 'text', useCustom: false, ...t(300, '默认思考块：梳理上下文与可用能力……') } },
    { when: { match: `${TAG}-T2` },
      then: { outputMode: 'text', useCustom: true, customText: `${TAG}-T2-REPLY 自定义输出已生效`,
        ...t(60, '') } },
    { when: { match: `${TAG}-T3`, afterTool: false },
      then: { outputMode: 'tool', toolSteps: [{ tool: t1, arguments: {} }], ...t(100, `选择单个只读工具 ${t1}……`) } },
    { when: { match: `${TAG}-T4`, afterTool: false },
      then: { outputMode: 'tool', toolSteps: [{ parallel: true, tools: [
        { tool: t1, arguments: {} }, { tool: t2, arguments: {} },
      ] }], ...t(100, `并行调用两个只读工具 ${t1}、${t2}……`) } },
    { when: { match: `${TAG}-T5` },
      then: { outputMode: 'error', errorStatus: 429, errorMessage: '模拟上游限流 429',
        thinkingMs: 60, thinkingText: '' } },
    { when: { match: `${TAG}-T6` },
      then: { outputMode: 'text', useCustom: true, structuredJson: true,
        customText: `{"ok":true,"case":"${TAG}-T6"}`, ...t(60, '') } },
    // 可控空文本：避免 outputMode=empty 触发宿主 6 次重试风暴
    { when: { match: `${TAG}-T7` },
      then: { outputMode: 'text', useCustom: true, customText: '',
        thinkingMs: 60, thinkingText: '检索后未找到可输出内容……', chunkDelayMs: 5, stream: true } },
    { when: { match: `${TAG}-T8` },
      then: { outputMode: 'text', useCustom: true, customText: `${TAG}-T8-DROP`,
        dropStream: true, ...t(60, '') } },
    { when: { match: `${TAG}-T9` },
      then: { outputMode: 'text', useCustom: true,
        customText: `${TAG}-T9-RECOVERED 异常场景后链路恢复`, ...t(60, '') } },
    { when: { afterTool: true },
      then: { outputMode: 'text', useCustom: true,
        customText: `${TAG}-CONVERGED 工具调用已完成并收敛`, ...t(60, '工具结果已返回，正在汇总……') } },
  ];
}

async function waitHostIdle(maxMs = 20000) {
  const end = Date.now() + maxMs;
  let lastSeq = -1;
  let stableSince = Date.now();
  while (Date.now() < end) {
    const list = await agent.getSeen(10);
    const top = (list.items || [])[0];
    if (top && top.seq !== lastSeq) { lastSeq = top.seq; stableSince = Date.now(); }
    else if (Date.now() - stableSince > 1500) return;
    await sleep(300);
  }
}

let cleanupDone = false;
let activeDesktop = null;
async function closeSession() {
  if (!activeDesktop) return;
  const d = activeDesktop;
  activeDesktop = null;
  await Promise.race([d.close().catch(() => {}), sleep(5000)]);
  killElectronTree(d);
  await sleep(2000); // 等单实例互斥与 Windows DSH_HOME 文件锁释放后再开独立 fixture
}
async function cleanup() {
  if (cleanupDone) return;
  cleanupDone = true;
  await closeSession();
  await agent.activateScenario(null).catch(() => {});
  await agent.applyPreset('default').catch(() => {});
}
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => { cleanup().finally(() => process.exit(130)); });
}

async function openSession(env) {
  let desktop;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      desktop = await _electron.launch({
        executablePath: DESKTOP_EXE, cwd: path.dirname(DESKTOP_EXE), env, args: [],
        chromiumSandbox: true, timeout: 45000,
      });
      break;
    } catch (e) {
      // Windows 上上一个 Electron 退出时可能短暂占用共享缓存目录
      if (attempt === 3 || !/Target page, context or browser has been closed|拒绝访问/.test(e.message)) throw e;
      stage(`electron launch retry ${attempt}: ${e.message.slice(0, 120)}`);
      await sleep(3000);
    }
  }
  activeDesktop = desktop;
  let page;
  const wDeadline = Date.now() + 60000;
  while (Date.now() < wDeadline) {
    page = desktop.windows().find(w => w.url().startsWith('dsh-app://app/'));
    if (page) break;
    await sleep(200);
  }
  if (!page) throw new Error('window timeout');
  report.steps.push('window_opened');
  stage('window opened');

  let booted = false;
  const bDeadline = Date.now() + 30000;
  while (Date.now() < bDeadline) {
    booted = await page.evaluate(() => {
      const s = document.querySelector('[data-dsh-boot]');
      return !(s && getComputedStyle(s).display !== 'none') && (document.body?.innerText || '').includes('新会话');
    }).catch(() => false);
    if (booted) break;
    await sleep(250);
  }
  report.bootReady = report.bootReady || booted;
  if (!booted) throw new Error('web boot timeout');
  report.steps.push('web_boot_ready');

  const skip = page.getByRole('button', { name: '暂时跳过' }).first();
  if (await skip.isVisible().catch(() => false)) { await skip.click().catch(() => {}); report.steps.push('wizard_skipped'); }

  // 等待并进入「默认工作区」；元素可能出现多个或晚于 boot，避免 strict mode 冲突被静默吞掉
  // 0.4 桌面默认停在 Roost 工作台页，需点「新会话」才切到带 composer 的 DSH 会话页
  const wsDeadline = Date.now() + 12000;
  let wsClicked = false;
  let newChatClicked = false;
  while (Date.now() < wsDeadline) {
    const composerReady = await page.locator('[data-composer-input="true"]').isVisible().catch(() => false);
    if (composerReady) break;
    const ws = page.getByText('默认工作区', { exact: true }).first();
    if (!wsClicked && await ws.isVisible().catch(() => false)) {
      await ws.click().catch(() => {});
      wsClicked = true;
      report.steps.push('workspace_clicked');
    }
    if (!newChatClicked && await page.locator('[data-composer-input="true"]').count().catch(() => 0) === 0) {
      const newChat = page.getByText('新会话', { exact: true }).first();
      if (await newChat.isVisible().catch(() => false)) {
        await newChat.click().catch(() => {});
        newChatClicked = true;
        report.steps.push('new_session_clicked');
      }
    }
    await sleep(400);
  }
  const composer = page.locator('[data-composer-input="true"]');
  if (!await composer.isVisible({ timeout: 8000 }).catch(() => false)) throw new Error('composer missing');
  // 等受管面板被宿主发现（/api/host 命中写 ok），避免宿主未在线时首条消息被吞
  const marker = env.V040_PANEL_MARKER;
  if (marker) {
    const pDeadline = Date.now() + 30000;
    while (Date.now() < pDeadline) {
      if (fs.existsSync(marker) && fs.readFileSync(marker, 'utf8').includes('ok')) break;
      await sleep(300);
    }
    report.steps.push('managed_panel_ready');
  }
  return { page, composer };
}

async function runUiChain(env, manifest) {
  await agent.applyPreset('default');
  let { page, composer } = await openSession(env);
  try {
    // 探针：确认模型名与当前会话声明工具，再据此注册剧本
    const probeSince = (await agent.snapshot()).seq;
    await composer.click({ timeout: 5000 });
    await page.keyboard.insertText(`${TAG}-PROBE 你好`);
    await page.keyboard.press('Enter');
    const probe = await assertMockModel(probeSince, 'roost-test-model', 12000);
    const declared = (probe.full.body?.tools || []).map(t => t.name || t.function?.name).filter(Boolean).sort();
    const tools = pickTools(declared);
    report.sessionScope = {
      declaredToolCount: declared.length, declaredTools: declared,
      hasRoostHostTools: declared.includes('qq_mute'), selectedTools: tools,
    };
    if (!tools.length) throw new Error('no safe declared tool for UI cases');
    await agent.saveScenario({ id: SCENARIO_ID, name: 'dsh-roost 全功能全链路（临时）', activate: true,
      ephemeral: true, ttlMs: 600000, rules: buildScenarioRules(tools) });
    report.steps.push('scenario_registered');
    stage(`scenario ready, tools=${tools.join(',')}`);

    async function sendCase(id, prompt, verify, opts = {}) {
      // 每个用例独立轮次状态，避免上一用例的 afterTool 污染下一用例首轮
      await agent.resetScenario(SCENARIO_ID);
      const since = (await agent.snapshot()).seq;
      const text = `${TAG}-${id} ${prompt}`;
      const rec = { id, prompt: text.slice(0, 100), ok: false };
      await composer.click({ timeout: 5000 });
      await page.keyboard.insertText(text);
      await page.keyboard.press('Enter');
      try {
        const hit = await agent.waitFor({ since, match: `${TAG}-${id}`,
          mainOnly: true, timeout: opts.waitMs || 12000 });
        rec.request = hit.ok ? {
          seq: hit.full.seq, id: hit.full.id, status: hit.full.status,
          protocol: hit.full.protocol, model: hit.full.body?.model,
          requestKind: hit.full.requestKind,
          toolCount: hit.item.toolCount, declaredTools: (hit.full.body?.tools || [])
            .map(t => t.name || t.function?.name).filter(Boolean),
          hasThinking: JSON.stringify(hit.full.body || {}).includes('thinking'),
          resolution: hit.item.resolution, decision: hit.item.decision,
        } : null;
        rec.ok = await verify(rec, since, page);
      } catch (e) {
        rec.error = e.message;
      }
      report.uiCases.push(rec);
      if (!rec.ok) report.findings.push(`ui:${id}`);
      stage(`case ${id}: ${rec.ok ? 'PASS' : 'FAIL'} ${rec.error || ''}`);
      flush();
      await sleep(opts.afterMs ?? 1200);
      return rec;
    }

    await sendCase('T1', '用默认输出回复', async (rec) =>
      !!rec.request && rec.request.status === 200
      && rec.request.resolution?.scenario?.ruleIndex === 0);
    await sendCase('T2', '用自定义输出回复', async (rec, since, p) => {
      if (!rec.request || rec.request.status !== 200) return false;
      const hit = await agent.waitFor({ since, match: `${TAG}-T2-REPLY`, mainOnly: true, timeout: 8000 });
      return hit.ok && (await p.evaluate(() => document.body?.innerText || '')).includes(`${TAG}-T2-REPLY`);
    });
    await sendCase('T3', `请调用 ${tools[0]}`, async (rec, since, p) => {
      if (!rec.request || !(rec.request.decision?.tools || []).includes(tools[0])) return false;
      const list = await agent.getSeen(40);
      const later = (list.items || []).filter(x => (x.seq || 0) > rec.request.seq && x.requestKind === 'main');
      const ok = later.every(x => !x.toolError);
      const conv = await agent.waitFor({ since, match: `${TAG}-CONVERGED`, mainOnly: true, timeout: 10000 });
      rec.convergence = conv.ok ? { seq: conv.full.seq, responseText: conv.full.responseText } : null;
      rec.toolError = later.map(x => x.toolError).find(Boolean) || null;
      await sleep(400);
      return ok && !!rec.convergence && (await p.evaluate(() => document.body?.innerText || '')).includes(`${TAG}-CONVERGED`);
    });
    await sendCase('T4', `并行调用 ${tools.join(' 和 ')}`, async (rec, since) => {
      if (!rec.request || (rec.request.decision?.tools || []).length < 2) return false;
      const conv = await agent.waitFor({ since, match: `${TAG}-CONVERGED`, mainOnly: true, timeout: 10000 });
      rec.convergence = conv.ok ? { seq: conv.full.seq, responseText: conv.full.responseText } : null;
      const list = await agent.getSeen(40);
      rec.toolError = (list.items || []).filter(x => (x.seq || 0) > rec.request.seq && x.requestKind === 'main')
        .map(x => x.toolError).find(Boolean) || null;
      return !!rec.convergence && !rec.toolError;
    });
    await sendCase('T6', '返回结构化 JSON', async (rec, since, p) => {
      if (!rec.request || rec.request.status !== 200) return false;
      const hit = await agent.waitFor({ since, match: `${TAG}-T6`, mainOnly: true, timeout: 8000 });
      let parsed = null; try { parsed = JSON.parse(hit.full.responseText || ''); } catch {}
      return hit.ok && parsed?.ok === true && parsed?.case === `${TAG}-T6`
        && (await p.evaluate(() => document.body?.innerText || '')).includes(`${TAG}-T6`);
    });
    await sendCase('T7', '可控空文本回复', async (rec, since) => {
      if (!rec.request || rec.request.status !== 200) return false;
      const list = await agent.getSeen(30);
      rec.retryCount = (list.items || []).filter(x => (x.seq || 0) >= since && x.requestKind === 'main').length;
      return rec.retryCount <= 2;
    }, { waitMs: 10000, afterMs: 1800 });
    await sendCase('T9', '恢复正常回复', async (rec, since, p) => {
      if (!rec.request || rec.request.status !== 200) return false;
      await agent.waitFor({ since, match: `${TAG}-T9-RECOVERED`, mainOnly: true, timeout: 10000 });
      await sleep(400);
      return (await p.evaluate(() => document.body?.innerText || '')).includes(`${TAG}-T9-RECOVERED`);
    });
    // 异常用例各自独立会话：断连 / 429 均触发宿主 5/5 重试，失败恢复期会吞掉同会话的下一条输入
    await sendCase('T8', '流式断连场景', async (rec) =>
      !!rec.request && rec.request.status === 200, { waitMs: 15000, afterMs: 1800 });
    await waitHostIdle();
    await closeSession();
    await sleep(1500);
    // 独立 fixture 目录：避免 Windows 上同 DSH_HOME 缓存目录残留文件锁导致二次启动失败
    const t5Fixture = prepareV040GuiFixture(`${fixtureHome}-t5`);
    ({ page, composer } = await openSession(t5Fixture.env));
    report.steps.push('fresh_session_for_T5');
    stage('fresh session for T5');
    await sendCase('T5', '触发限流错误', async (rec, since) => {
      if (!rec.request) return false;
      const list = await agent.getSeen(40);
      const retries = (list.items || []).filter(x => (x.seq || 0) >= since
        && x.requestKind === 'main' && Number(x.status) === 429);
      rec.retryCount = retries.length;
      return retries.length >= 1;
    }, { waitMs: 35000, afterMs: 1500 });

    const expand = page.getByText(/已完成，用时|已思考|思考过程/).first();
    if (await expand.isVisible().catch(() => false)) {
      await expand.click().catch(() => {});
      await sleep(300);
      report.expanded = true;
    }
    report.pageText = (await page.evaluate(() => document.body?.innerText || '').catch(() => ''))
      .replace(/\s+/g, ' ').slice(-2200);
    const shot = path.join(HARNESS, 'runs', 'dsh-full-chain.png');
    fs.mkdirSync(path.dirname(shot), { recursive: true });
    await page.screenshot({ path: shot, fullPage: false }).catch(() => {});
    report.screenshot = shot;
    report.steps.push('ui_cases_done');

    const portsFile = path.join(fixtureHome, 'data', 'dsh-roost', 'ports.json');
    if (fs.existsSync(portsFile)) {
      const ports = JSON.parse(fs.readFileSync(portsFile, 'utf8'));
      const port = ports.dsh?.actual;
      if (port) {
        try {
          const h = await (await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(3000) })).json();
          report.hostApi.push({ path: '/health', port, ok: h.ok === true, body: h });
        } catch (e) { report.hostApi.push({ path: '/health', port, ok: false, error: e.message }); }
      }
      report.evidence.ports = ports;
    }
    const markers = ['review-log.json', 'events.db', 'session.v4.jsonl.zstd'];
    for (const m of markers) {
      report.evidence[m] = [];
      const walk = (dir, depth = 0) => {
        if (depth > 5 || !fs.existsSync(dir)) return;
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
          const p = path.join(dir, e.name);
          if (e.isDirectory()) walk(p, depth + 1);
          else if (e.name === m) report.evidence[m].push(path.relative(fixtureHome, p));
        }
      };
      walk(fixtureHome);
    }
  } finally {
    await cleanup();
  }
  const declared = new Set();
  for (const c of report.uiCases) for (const t of (c.request?.declaredTools || [])) declared.add(t);
  report.evidence.declaredTools = [...declared].sort();
  report.evidence.missingFromRequest = report.manifest.names.filter(n => !declared.has(n));
}

async function main() {
  const s0 = await agent.snapshot();
  if (!s0.llmspy.online) throw new Error('mock-live / LLMSpy not online');
  const manifest = prepareKernelAndManifest();
  report.steps.push('kernel_synced');
  stage('kernel synced');
  await runProtocolMatrix();
  report.steps.push('protocol_matrix_done');
  stage(`protocol matrix: ${report.protocolCases.filter(c => c.ok).length}/${report.protocolCases.length}`);
  const prep = prepareV040GuiFixture(fixtureHome);
  const { env, patchFile, baseURL } = prep;
  report.fixture = { home: fixtureHome, patchFile, providerBaseURL: baseURL };
  await runUiChain(env, manifest);
  const spy = await agent.getLlmspy({ project: 'roost-mock-live', limit: 100, full: 1 });
  report.evidence.llmspyCount = Array.isArray(spy) ? spy.length : (spy?.items?.length || 0);
  report.ok = !report.findings.length
    && report.protocolCases.every(c => c.ok)
    && report.uiCases.length === 9 && report.uiCases.every(c => c.ok);
  flush();
  console.log(JSON.stringify({
    ok: report.ok, kernel: report.kernel, findings: report.findings,
    protocolPass: `${report.protocolCases.filter(c => c.ok).length}/${report.protocolCases.length}`,
    uiPass: `${report.uiCases.filter(c => c.ok).length}/${report.uiCases.length}`,
    uiCases: report.uiCases.map(c => ({ id: c.id, ok: c.ok, status: c.request?.status,
      model: c.request?.model, tools: c.request?.toolCount, error: c.error })),
    declaredTools: report.evidence.declaredTools?.length,
    hostApi: report.hostApi, evidence: report.evidence,
    screenshot: report.screenshot, reportFile: outFile,
  }, null, 2));
  process.exitCode = report.ok ? 0 : 1;
  setTimeout(() => process.exit(report.ok ? 0 : 1), 1500).unref();
}

main().catch(e => {
  report.findings.push('exception: ' + e.message);
  flush();
  console.error(JSON.stringify({ ok: false, findings: report.findings,
    protocolPass: `${report.protocolCases.filter(c => c.ok).length}/${report.protocolCases.length}`,
    uiPass: `${report.uiCases.filter(c => c.ok).length}/${report.uiCases.length}`,
    uiCases: report.uiCases.map(c => ({ id: c.id, ok: c.ok })), reportFile: outFile }, null, 2));
  process.exit(1);
});
