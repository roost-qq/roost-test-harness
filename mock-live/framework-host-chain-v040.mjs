#!/usr/bin/env node
/**
 * 0.4 桌面基座原生受管链路：框架测试会话 → 受管面板 launcher → DesktopHostProcess → dsh-roost → mock-live。
 *
 * 与 0.3 版 framework-host-chain-test.mjs 的差异：
 *   0.4 不再由外部框架直接被 dsh-roost 连入，而是 dsh-roost 在受管模式下
 *   通过 setup.start() 自己 fork 受管面板进程，并用 roost-panel-session IPC +
 *   /api/host 发现真实 host 端口。因此这里启动的是「宿主托管的受管面板」，
 *   再把其 host 指向框架 --mock 实例（15299/6807），由框架测试会话注入消息。
 *
 * 运行器：Node 24 + tsx（需加载 0.4 源码中的 host-process.ts / project-manager.ts）。
 * 用法：node --import <tsx> framework-host-chain-v040.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { DesktopHostProcess } from 'file:///D:/WorkBuddy/rd-main-test/v040/src/upstream/deepseek-harness/apps/desktop/src/host-process.ts';
import { createPluginProfile, applyRoostProfileDefaults, installationWorkspaces } from 'file:///D:/WorkBuddy/rd-main-test/v040/src/upstream/deepseek-harness/apps/desktop/src/project-manager.ts';
import * as agent from './agent-client.mjs';
import { SCHEMA, makeReport, flushReport } from './v040/common.mjs';

const require = createRequire(import.meta.url);
const HARNESS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const V040_SRC = process.env.V040_SOURCE_DIR || 'D:/WorkBuddy/rd-main-test/v040/src';
const UNPCK = path.join(V040_SRC, 'upstream/deepseek-harness/apps/desktop/.desktop-build/targets/win-x64/unsigned-artifacts/win-unpacked');
const EXE = path.join(UNPCK, 'Roost Desktop.exe');
const RUNTIME_DIR = path.join(UNPCK, 'resources/app.asar/dsh');
const RUNTIME = path.join(UNPCK, 'resources/runtime');
const TOOLS = path.join(V040_SRC, '.tools');
const NODE24 = path.join(TOOLS, 'node-v24.22.3-win-x64/node.exe');
const FRAMEWORK_ROOT = path.resolve(process.env.FRAMEWORK_ROOT || path.join(HARNESS, '..', 'douluo', 'bot'));
const FRAMEWORK = (process.env.FRAMEWORK_UI_URL || 'http://127.0.0.1:15299').replace(/\/+$/, '');
const FRAMEWORK_PORT = Number(process.env.FRAMEWORK_HOST_PORT || 6807);
const TAG = `CHAIN40-${Date.now()}`;
const SHORT = TAG.slice(-6);
const sandbox = path.join(HARNESS, 'fixture', `v040-chain-${Date.now()}`);
const outFile = process.env.CHAIN_OUT ? path.resolve(process.env.CHAIN_OUT) : path.join(HARNESS, 'reports', 'framework-host-chain-v040.json');
const REVIEW_ON = process.env.CHAIN_REVIEW === 'on';
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const stage = (m) => process.stderr.write(`[chain-v040 ${new Date().toISOString().slice(11, 19)}] ${m}\n`);
const report = makeReport('framework-host-chain-v040', { tag: TAG, ledger: {} });
function flush() {
  flushReport(report, outFile);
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
  return { token: cfg.host.token, url: `http://127.0.0.1:${FRAMEWORK_PORT}` };
}
function readManifest() {
  const out = execFileSync(process.execPath, [path.join(HARNESS, 'harness.js'), 'tools'], {
    encoding: 'utf8',
    env: { ...process.env, DSH_ROOST_DIR: path.join(HARNESS, 'fixture', 'kernel-root', 'node_modules', 'dsh-roost') },
  });
  return JSON.parse(out);
}
const namesOf = (full) => (full?.body?.tools || []).map(t => t.name || t.function?.name).filter(Boolean).sort();
const CONDITIONAL_TOOLS = new Set(['qq_who', 'persona_view_reference_images', 'ext_memory_search', 'ext_memory_note', 'bg_list', 'bg_cancel']);

async function api(p, body) {
  try {
    const r = await fetch(FRAMEWORK + p, {
      method: body ? 'POST' : 'GET',
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(6000),
    });
    return await r.json().catch(() => null);
  } catch (e) {
    if (p === '/api/status') return null; // 框架未起时属预期
    stage(`api ${p} failed: ${e.message} ${e.cause?.message || ''}`);
    throw e;
  }
}
const G1 = `chain-g1-${SHORT}`, G2 = `chain-g2-${SHORT}`, C1 = `chain-c1-${SHORT}`;
const SESSIONS = [
  { kind: 'group', chatId: G1, name: '宿主协议·群文本' },
  { kind: 'group', chatId: G2, name: '宿主协议·群工具' },
  { kind: 'c2c', chatId: C1, name: '宿主协议·私聊' },
];
/** 框架 /api/mock/message 契约是 groupId/userId/userName，不是 chatId/name */
async function sendMessage(kind, chatId, text, userId) {
  return api('/api/mock/message', {
    kind,
    groupId: kind === 'group' ? chatId : '',
    userId: kind === 'group' ? (userId || 'test-user-1') : chatId,
    userName: SESSIONS.find(s => s.chatId === chatId)?.name || '测试会话',
    text,
  });
}

let host = null;
let frameworkChild = null;
async function main() {
  try {
    stage('step 0: snapshot');
    const snap = await agent.snapshot();
    if (!snap.llmspy.online) throw new Error('mock-live not online');
    const hostCfg = readHostToken();
    stage('step 0: readManifest');
    const manifest = readManifest();

    // 1) 框架侧：确保 --mock 实例在线并建测试会话
    let st = await api('/api/status');
    if (!st) {
      frameworkChild = spawn(process.execPath, ['src/main.js', '--mock', '--serve', '--no-open'], {
        cwd: FRAMEWORK_ROOT, env: { ...process.env, ROOST_WEBUI_PORT: '15299' }, stdio: 'ignore', windowsHide: true,
      });
      for (let i = 0; i < 60; i++) {
        st = await api('/api/status');
        if (st) break;
        await sleep(1000);
      }
    }
    if (!st || st.mock !== true) throw new Error('framework --mock unavailable');
    for (const s of SESSIONS) {
      const r = await api('/api/mock/session', s);
      if (!r?.ok) throw new Error('create mock session failed: ' + JSON.stringify(r));
    }
    const ledgerBefore = await api('/api/ledger/stats?fast=1');
    report.ledger.before = ledgerBefore.byChat || [];
    stage(`created ${SESSIONS.length} framework test sessions`);

    // 2) 0.4 受管 profile：内置 dsh-roost（不走被测内核注入，因受管发现依赖 0.4 内置 desktop-managed）
    const profile = path.join(sandbox, 'profiles/desktop');
    const data = path.join(sandbox, 'roost-data');
    const program = path.join(sandbox, 'roost');   // ROOST_HOME 必须与代码根一致，否则 verifyIdentity 拒绝
    const installation = path.join(sandbox, 'installation');
    const workspace = installationWorkspaces(installation);
    for (const d of [profile, data, program, installation, path.join(sandbox, 'temp')]) fs.mkdirSync(d, { recursive: true });
    const INJECT_KERNEL = process.env.V040_INJECT_KERNEL === '1';
    report.meta = { base: 'v040', kernel: INJECT_KERNEL ? 'injected' : 'builtin', frameworkPort: FRAMEWORK_PORT };
    createPluginProfile(profile, INJECT_KERNEL ? [] : ['dsh-roost']);
    applyRoostProfileDefaults(profile, workspace);
    if (INJECT_KERNEL) {
      // 直接链接自己修改过的 dsh-roost（fixture/kernel-root 由 ensureKernelDsh 从 douluo/dsh-roost 同步）
      const srcKernel = path.join(HARNESS, 'fixture', 'kernel-root', 'node_modules', 'dsh-roost');
      if (!fs.existsSync(path.join(srcKernel, 'package.json'))) throw new Error('kernel-root dsh-roost missing; run ensureKernelDsh first');
      const nm = path.join(profile, 'node_modules');
      fs.mkdirSync(nm, { recursive: true });
      for (const name of ['dsh-roost', 'roost-kernel-under-test']) {
        fs.cpSync(srcKernel, path.join(nm, name), {
          recursive: true,
          filter: src => !['.git', 'node_modules', 'test', 'docs', 'ts-src', 'client-src'].includes(path.basename(src)),
        });
      }
      const pkg = JSON.parse(fs.readFileSync(path.join(profile, 'package.json'), 'utf8'));
      const ver = JSON.parse(fs.readFileSync(path.join(srcKernel, 'package.json'), 'utf8')).version || '1.5.0';
      pkg.dependencies = { ...pkg.dependencies, 'dsh-roost': ver, 'roost-kernel-under-test': ver };
      pkg.dsh = pkg.dsh || {};
      pkg.dsh.profile = pkg.dsh.profile || {};
      pkg.dsh.profile.bundles = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'roost-kernel-under-test'];
      fs.writeFileSync(path.join(profile, 'package.json'), JSON.stringify(pkg, null, 2) + '\n', 'utf8');
      stage('kernel injected from ' + srcKernel);
    }
    const mockPatch = `
- id: llm-deepseek
  disabled: true
- id: llm-deepseek-account
  disabled: true
- id: agent-default-model
  config:
    provider: roost-mock
    model: roost-test-model
- name: "@deepseek-ai/dsh-agent-default-model"
  config:
    provider: roost-mock
    model: roost-test-model
- id: llm-pi-ai
  config:
    providers:
      roost-mock:
        displayName: "Roost Mock Local (非官方本地模拟)"
        apiKey: local-test-key
        headers:
          Authorization: "Bearer local-test-key"
        api: openai-completions
        baseURL: http://127.0.0.1:18080/@roost-mock-live/mock/v1
        models:
          - id: roost-test-model
            name: "Roost Mock Test Model (本地模拟·非官方)"
            contextWindow: 128000
            maxTokens: 8192
            reasoningEfforts:
              low: "low"
              high: "high"
- id: webserver
  config:
    host: 127.0.0.1
    port: 0
`;
    fs.appendFileSync(path.join(profile, 'cordis.patch.yml'), '\n' + mockPatch, 'utf8');
    fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({
      roostHost: { enabled: true, url: hostCfg.url, token: hostCfg.token, transport: 'sse', autoStart: false },
      ...(REVIEW_ON ? {} : { review: { enabled: false } }),
    }, null, 2), 'utf8');

    // 3) 受管面板 launcher：真实 startWebServer + roost-panel-session IPC + /api/host 指向框架 6807
    fs.cpSync(path.join(UNPCK, 'resources/roost-qq'), program, { recursive: true });
    const marker = path.join(sandbox, 'panel-session.txt');
    fs.writeFileSync(path.join(program, 'panel-fixture.json'), JSON.stringify({
      globalCfg: { webui: { host: '127.0.0.1', port: 0, portTries: 1 } },
      marker,
      direct: { state: { port: FRAMEWORK_PORT, state: 'running' }, cfg: { enabled: true, tokenSet: true } },
      displace: null,
    }), 'utf8');
    fs.writeFileSync(path.join(program, 'src/main.js'), `
import { appendFileSync, readFileSync } from 'node:fs'
import { startWebServer } from './web/server.js'
process.once('disconnect', () => process.exit(0))
globalThis.fetch = async () => { throw new Error('Offline fixture panel') }
const { globalCfg, direct, marker } = JSON.parse(readFileSync('panel-fixture.json', 'utf8'))
const bot = {
  id: 'main', name: 'Isolated bot', state: 'online', online: true, takenOver: false,
  cfg: { id: 'main', appId: '123456789', host: { enabled: true, port: ${FRAMEWORK_PORT}, token: '${hostCfg.token}' } },
  async goOnline() { appendFileSync(marker + '.logins', '1'); this.state = 'online'; this.online = true; this.takenOver = false; return this.state },
  host: { snapshot: () => direct, capability: () => ({}) },
}
const panel = await startWebServer({ globalCfg, runtimes: [bot], mock: true })
if (!panel) throw new Error('Fixture panel did not start')
process.on('message', (msg) => {
  if (msg?.type === 'roost-panel-session') {
    process.send?.({ type: 'roost-panel-session', port: panel.server.address().port, sid: 'a'.repeat(64) })
  }
})
const originals = panel.server.listeners('request')
panel.server.removeAllListeners('request')
panel.server.on('request', (request, response) => {
  if (request.url === '/api/host') {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify(direct))
    if (/roost_sid=/.test(request.headers.cookie || '')) appendFileSync(marker, 'ok\\n')
    return
  }
  for (const fn of originals) fn(request, response)
})
`, 'utf8');

    // 4) 启动 0.4 Node 模式宿主并显式启动受管面板
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) =>
      /^(?:PROCESSOR_.+|NUMBER_OF_PROCESSORS|ProgramData|(?:Common)?Program(?:Files(?:\(x86\))?|W6432)|SystemRoot|windir|SystemDrive|ComSpec|PATHEXT|OS)$/i.test(k)));
    Object.assign(env, {
      PATH: [path.join(process.env.SystemRoot, 'System32'), process.env.SystemRoot].join(';'),
      TEMP: path.join(sandbox, 'temp'), TMP: path.join(sandbox, 'temp'),
      DSH_HOME: sandbox, HOME: sandbox, USERPROFILE: sandbox,
      XDG_CACHE_HOME: sandbox, XDG_CONFIG_HOME: sandbox, XDG_STATE_HOME: sandbox,
      APPDATA: path.join(sandbox, 'roaming'), LOCALAPPDATA: path.join(sandbox, 'local'),
      NARB_NATIVE_CACHE_DIR: path.join(sandbox, 'cache'),
      ROOST_HOME: program, DSH_ROOST_DATA: data,
      ROOST_DESKTOP_WORKSPACE_ROOT: workspace, ROOST_DESKTOP_DATA_ROOT: path.join(sandbox, 'data'),
      ROOST_DESKTOP_QQ_DIR: program, ROOST_DESKTOP_MANAGED: '1',
      DEEPSEEK_BASE_URL: 'http://127.0.0.1:18080/@roost-mock-live/mock/v1',
      DEEPSEEK_API_KEY: 'local-test-key', ROOST_MOCK_API_KEY: 'local-test-key',
      DSH_DESKTOP_DIAGNOSTIC_FILE: path.join(sandbox, 'diagnostic.txt'),
    });
    host = new DesktopHostProcess(EXE, RUNTIME_DIR, profile, {
      environment: env,
      primaryRuntime: path.join(RUNTIME, 'primary-runtime'),
      packageManager: { pnpm: path.join(TOOLS, 'pnpm/bin/pnpm.mjs'), nodeBin: path.join(TOOLS, 'node-v24.22.3-win-x64') },
    });
    const ready = await Promise.race([
      host.start(),
      new Promise((_, rej) => setTimeout(() => rej(new Error('host.start timeout 60s')), 60000)),
    ]);
    const authHeaders = { cookie: ready.authenticationCookie, 'sec-fetch-site': 'same-origin' };
    const dshFetch = (p, body) => fetch(new URL('/roost/api' + p, ready.url), {
      method: body ? 'POST' : 'GET', headers: { ...authHeaders, 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(8000),
    }).then(async r => await r.json().catch(() => ({ error: `HTTP ${r.status}` }))).catch(e => ({ error: e.message }));
    const start = await dshFetch('/setup/start', {});
    stage('setup/start ' + JSON.stringify(start).slice(0, 300));
    if (!start?.ok) throw new Error('setup/start failed: ' + JSON.stringify(start));

    let connections = 0;
    const cDeadline = Date.now() + 50000;
    while (Date.now() < cDeadline) {
      const s = await api('/api/status');
      connections = Number(s?.host?.connections || 0);
      if (connections > 0) break;
      await sleep(500);
    }
    check('host_connected', connections > 0, `connections=${connections}`);
    if (!connections) throw new Error('dsh-roost did not connect to framework host protocol');

    await agent.saveScenario({
      id: 'framework-chain-v040', name: '0.4 框架测试会话链路（临时）', activate: true,
      ephemeral: true, ttlMs: 600000,
      rules: [
        { when: { match: `${TAG}-HELLO` }, then: { outputMode: 'text', useCustom: true, customText: `${TAG}-HELLO-OK`, thinkingMs: 50, thinkingText: '模拟思考：解析群聊意图……', chunkDelayMs: 5, stream: true } },
        { when: { match: `${TAG}-C2C` }, then: { outputMode: 'text', useCustom: true, customText: `${TAG}-C2C-OK`, thinkingMs: 50, thinkingText: '模拟思考：解析私聊意图……', chunkDelayMs: 5, stream: true } },
        { when: { afterTool: true }, then: { outputMode: 'text', useCustom: true, customText: `${TAG}-CONVERGED`, thinkingMs: 50, thinkingText: '', chunkDelayMs: 5, stream: true } },
        { when: { match: `${TAG}-TOOL`, afterTool: false }, then: { outputMode: 'tool', toolSteps: [{ tool: 'qq_group_info', arguments: {} }], thinkingMs: 50, thinkingText: '模拟思考：查询群信息……', chunkDelayMs: 5, stream: true } },
      ],
    });

    // 5) 用例 1：群聊文本
    const since1 = (await agent.snapshot()).seq;
    const inject1 = await sendMessage('group', G1, `${TAG}-HELLO 你好`);
    const hit1 = await agent.waitFor({ since: since1, match: `${TAG}-HELLO`, mainOnly: true, timeout: 15000 });
    if (!hit1.ok) {
      stage('decisions: ' + JSON.stringify(await dshFetch('/group/decisions?limit=10')).slice(0, 1200));
      stage('roost-status: ' + JSON.stringify(await dshFetch('/status')).slice(0, 1200));
    }
    const tools1 = namesOf(hit1.full);
    const missing = manifest.names.filter(t => !tools1.includes(t));
    const unexpectedMissing = missing.filter(t => !CONDITIONAL_TOOLS.has(t));
    report.cases.groupText = { inject: inject1, ok: hit1.ok, seq: hit1.full?.seq, model: hit1.full?.body?.model,
      protocol: hit1.full?.protocol, requestKind: hit1.full?.requestKind, toolCount: tools1.length,
      manifestCount: manifest.count, missingTools: missing, conditionalTools: [...CONDITIONAL_TOOLS], unexpectedMissing,
      responseText: hit1.full?.responseText, resolution: hit1.item?.resolution };
    check('group_text_model', hit1.ok && hit1.full?.body?.model === 'roost-test-model', `model=${hit1.full?.body?.model}`);
    check('group_text_46_host_tools', unexpectedMissing.length === 0 && tools1.includes('qq_mute'),
      `declared=${tools1.length}/${manifest.count}, conditionalAbsent=${missing.length}`);
    check('group_text_response', String(hit1.full?.responseText || '').includes(`${TAG}-HELLO-OK`), String(hit1.full?.responseText || '').slice(0, 60));
    flush();

    // 6) 用例 2：群聊工具调用 → tool_result → 收敛
    const since2 = (await agent.snapshot()).seq;
    const inject2 = await sendMessage('group', G2, `${TAG}-TOOL 查下群信息`);
    const hit2 = await agent.waitFor({ since: since2, match: `${TAG}-TOOL`, tool: 'qq_group_info', mainOnly: true, timeout: 15000 });
    const decisionTools = hit2.full?.decision?.tools || hit2.item?.decision?.tools || [];
    report.cases.groupTool = { inject: inject2, ok: hit2.ok, seq: hit2.full?.seq, decisionTools, toolCount: hit2.item?.toolCount };
    check('group_tool_use_emitted', hit2.ok && decisionTools.includes('qq_group_info'), `decisionTools=${JSON.stringify(decisionTools)}`);
    let toolError = null, toolResultHit = null;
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
    const conv = await agent.waitFor({ since: since2, match: 'CONVERGED', mainOnly: true, timeout: 12000 });
    report.cases.groupTool.convergence = conv.ok ? { seq: conv.full?.seq, responseText: conv.full?.responseText } : null;
    check('group_tool_convergence', conv.ok && String(conv.full?.responseText || '').includes(`${TAG}-CONVERGED`),
      String(conv.full?.responseText || '').slice(0, 60));
    flush();

    // 7) 用例 3：私聊测试会话
    const since3 = (await agent.snapshot()).seq;
    const inject3 = await sendMessage('c2c', C1, `${TAG}-C2C 在吗`);
    const hit3 = await agent.waitFor({ since: since3, match: `${TAG}-C2C`, mainOnly: true, timeout: 15000 });
    const tools3 = namesOf(hit3.full);
    const c2cMissing = manifest.names.filter(t => !tools3.includes(t));
    report.cases.c2c = { inject: inject3, ok: hit3.ok, seq: hit3.full?.seq, model: hit3.full?.body?.model,
      toolCount: tools3.length, missingTools: c2cMissing,
      unexpectedMissing: c2cMissing.filter(t => !CONDITIONAL_TOOLS.has(t)), responseText: hit3.full?.responseText };
    check('c2c_reply_and_tools', hit3.ok && String(hit3.full?.responseText || '').includes(`${TAG}-C2C-OK`)
      && report.cases.c2c.unexpectedMissing.length === 0,
      `response=${String(hit3.full?.responseText || '').slice(0, 60)}, tools=${tools3.length}`);
    flush();

    // 8) 账本与状态取证
    await sleep(1500);
    const ledgerAfter = await api('/api/ledger/stats?fast=1');
    report.ledger.after = ledgerAfter.byChat || [];
    for (const s of SESSIONS) {
      const before = Number((report.ledger.before.find(x => x.chatId === s.chatId)?.rows) || 0);
      const after = Number((report.ledger.after.find(x => x.chatId === s.chatId)?.rows) || 0);
      check(`ledger_${s.kind}_${s.chatId}`, after >= before + 2, `${before} -> ${after}`);
    }
    report.hostStatus = await dshFetch('/status');
    report.dshLogs = await dshFetch('/logs?limit=300');
    report.frameworkHostStatus = (await api('/api/status'))?.host || null;
    for (const e of (report.dshLogs?.entries || []).slice(-25)) {
      stage(`dsh-log [${e.level}] ${String(e.text || e.message || '').slice(0, 200)}`);
    }
    report.ok = report.findings.length === 0;
    flush();
    console.log(JSON.stringify({ ok: report.ok, findings: report.findings, report: outFile }, null, 2));
  } catch (e) {
    report.findings.push('exception: ' + e.message);
    flush();
    console.error('CHAIN-V040 ERROR:', e.stack || e.message);
    process.exitCode = 1;
  } finally {
    if (host) await host.stop().catch(() => {});
    if (frameworkChild) try { frameworkChild.kill(); } catch {}
    await agent.activateScenario(null).catch(() => {});
  }
}
main();
