#!/usr/bin/env node
/**
 * 0.4 受管链路启动器（供三层矩阵复用）。
 *
 * 与 framework-host-chain-v040.mjs 使用同一套隔离沙箱与受管面板启动流程，
 * 但把沙箱路径、patch 与 config 扩展参数化；不改动既有链路脚本，避免回归。
 */
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { DesktopHostProcess } from 'file:///D:/WorkBuddy/rd-main-test/v040/src/upstream/deepseek-harness/apps/desktop/src/host-process.ts';
import { createPluginProfile, applyRoostProfileDefaults, installationWorkspaces } from 'file:///D:/WorkBuddy/rd-main-test/v040/src/upstream/deepseek-harness/apps/desktop/src/project-manager.ts';
import { HARNESS, EXE, UNPCK, TOOLS, NODE24, FRAMEWORK_ROOT, sleep } from './common.mjs';
import { provisionExtensions, allocateExtApiPort } from './ext-provision.mjs';

const RUNTIME_DIR = path.join(UNPCK, 'resources/app.asar/dsh');
const RUNTIME = path.join(UNPCK, 'resources/runtime');
const KERNEL_SRC = path.join(HARNESS, 'fixture', 'kernel-root', 'node_modules', 'dsh-roost');
const KERNEL_COPY_EXCLUDE = new Set(['.git', 'node_modules', 'test', 'docs', 'ts-src', 'client-src']);

/** 把被测 dsh-roost 副本注入 profile（与 framework-host-chain-v040 的 INJECT_KERNEL 同口径） */
export function injectKernelProfile(profile, log = () => {}) {
  const pkgFile = path.join(KERNEL_SRC, 'package.json');
  if (!fs.existsSync(pkgFile)) {
    throw new Error(`kernel-root dsh-roost missing (${pkgFile}); run ensureKernelDsh first`);
  }
  const nm = path.join(profile, 'node_modules');
  fs.mkdirSync(nm, { recursive: true });
  for (const name of ['dsh-roost', 'roost-kernel-under-test']) {
    fs.cpSync(KERNEL_SRC, path.join(nm, name), {
      recursive: true,
      filter: (src) => !KERNEL_COPY_EXCLUDE.has(path.basename(src)),
    });
  }
  const version = JSON.parse(fs.readFileSync(pkgFile, 'utf8')).version || '1.5.0';
  const pkgPath = path.join(profile, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  pkg.dependencies = { ...pkg.dependencies, 'dsh-roost': version, 'roost-kernel-under-test': version };
  pkg.dsh = pkg.dsh || {};
  pkg.dsh.profile = pkg.dsh.profile || {};
  pkg.dsh.profile.bundles = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'roost-kernel-under-test'];
  fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8');
  log('kernel injected from ' + KERNEL_SRC);
}

/** 给隔离面板分配一个本机空闲端口（非受管内核按 webui.port 探活，不能再用 0 随机端口） */
function allocateLocalPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen({ host: '127.0.0.1', port: 0, exclusive: true }, () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

const mockPatch = (apiPort) => `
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
    port: ${apiPort || 0}
`;

export const readHostToken = () => {
  const cfg = JSON.parse(fs.readFileSync(path.join(FRAMEWORK_ROOT, 'config', 'bots', 'main.json'), 'utf8'));
  if (!cfg.host?.token) throw new Error('framework host token missing');
  return { token: cfg.host.token, url: `http://127.0.0.1:${Number(process.env.FRAMEWORK_HOST_PORT || 6807)}`, owners: Array.isArray(cfg.owners) ? cfg.owners : [] };
};

export const readManifest = () => JSON.parse(execFileSync(process.execPath, [path.join(HARNESS, 'harness.js'), 'tools'], {
  encoding: 'utf8',
  env: { ...process.env, DSH_ROOST_DIR: path.join(HARNESS, 'fixture', 'kernel-root', 'node_modules', 'dsh-roost') },
}));

const apiOf = (base) => async (p, body) => {
  const r = await fetch(base + p, {
    method: body ? 'POST' : 'GET',
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(6000),
  });
  return await r.json().catch(() => null);
};

function assertMock(st) {
  if (st && st.mock !== true) throw new Error('framework --mock unavailable');
  return st;
}

async function waitFrameworkMock(api) {
  for (let i = 0; i < 60; i++) {
    await sleep(1000);
    const cur = await api('/api/status').catch(() => null);
    if (cur && cur.mock === true) return true;
    if (cur) throw new Error('framework --mock unavailable');
  }
  return false;
}

async function ensureFrameworkMock(api) {
  if (assertMock(await api('/api/status').catch(() => null))) return null;
  const child = spawn(process.execPath, ['src/main.js', '--mock', '--serve', '--no-open'], {
    cwd: FRAMEWORK_ROOT, env: { ...process.env, ROOST_WEBUI_PORT: '15299' }, stdio: 'ignore', windowsHide: true,
  });
  if (await waitFrameworkMock(api)) return child;
  throw new Error('framework --mock unavailable');
}

function panelMainJs(frameworkPort, hostToken) {
  return `
import { appendFileSync, readFileSync } from 'node:fs'
import { startWebServer } from './web/server.js'
process.once('disconnect', () => process.exit(0))
globalThis.fetch = async () => { throw new Error('Offline fixture panel') }
const { globalCfg, direct, marker } = JSON.parse(readFileSync('panel-fixture.json', 'utf8'))
const bot = {
  id: 'main', name: 'Isolated bot', state: 'online', online: true, takenOver: false,
  cfg: { id: 'main', appId: '123456789', host: { enabled: true, port: ${frameworkPort}, token: '${hostToken}' } },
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
`;
}

function writePanelFixture(sandbox, program, { frameworkPort, hostToken, panelPort = 0 }) {
  const marker = path.join(sandbox, 'panel-session.txt');
  fs.writeFileSync(path.join(program, 'panel-fixture.json'), JSON.stringify({
    globalCfg: { webui: { host: '127.0.0.1', port: panelPort, portTries: 1 } },
    marker,
    direct: { state: { port: frameworkPort, state: 'running' }, cfg: { enabled: true, tokenSet: true } },
    displace: null,
  }), 'utf8');
  fs.writeFileSync(path.join(program, 'src/main.js'), panelMainJs(frameworkPort, hostToken), 'utf8');
}

async function resolveSandboxPorts(injectKernel, extIds, apiPort) {
  const panelPort = injectKernel ? await allocateLocalPort() : 0;
  const extPort = extIds.length ? await allocateExtApiPort(apiPort) : (apiPort || 0);
  return { panelPort, extPort };
}

function setupProfile({ profile, workspace, injectKernel, log, extPort, extraPatch }) {
  createPluginProfile(profile, injectKernel ? [] : ['dsh-roost']);
  applyRoostProfileDefaults(profile, workspace);
  if (injectKernel) injectKernelProfile(profile, log);
  fs.appendFileSync(path.join(profile, 'cordis.patch.yml'), '\n' + mockPatch(extPort) + '\n' + extraPatch, 'utf8');
}

function writeSandboxConfig({ data, hostCfg, injectKernel, program, extraConfig }) {
  fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({
    roostHost: { enabled: true, url: hostCfg.url, token: hostCfg.token, transport: 'sse', autoStart: false },
    review: { enabled: false },
    ...(injectKernel ? { setup: { roostDir: program } } : {}),
    ...extraConfig,
  }, null, 2), 'utf8');
}

function writePanelProgram(program, panelPort) {
  if (!panelPort) return;
  fs.mkdirSync(path.join(program, 'config'), { recursive: true });
  fs.writeFileSync(path.join(program, 'config', 'bot.json'), JSON.stringify({
    webui: { host: '127.0.0.1', port: panelPort, openBrowser: false },
  }, null, 2), 'utf8');
}

async function buildSandbox(opts) {
  const { prefix, extraPatch, extraConfig, preStart, extIds, apiPort, hostCfg, log } = opts;
  const frameworkPort = Number(process.env.FRAMEWORK_HOST_PORT || 6807);
  const sandbox = path.join(HARNESS, 'fixture', `${prefix}${Date.now()}`);
  const profile = path.join(sandbox, 'profiles/desktop');
  const data = path.join(sandbox, 'roost-data');
  const program = path.join(sandbox, 'roost');
  const installation = path.join(sandbox, 'installation');
  const workspace = installationWorkspaces(installation);
  for (const d of [profile, data, program, installation, path.join(sandbox, 'temp')]) fs.mkdirSync(d, { recursive: true });
  const injectKernel = process.env.V040_INJECT_KERNEL !== '0';
  const { panelPort, extPort } = await resolveSandboxPorts(injectKernel, extIds, apiPort);
  setupProfile({ profile, workspace, injectKernel, log, extPort, extraPatch });
  const extInfo = await provisionExtensions({ data, profile, extIds, apiPort: extPort });
  if (extIds.length) log(`provisioned extensions: ${extInfo.ids.join(',')} apiPort=${extInfo.apiPort}`);
  writeSandboxConfig({ data, hostCfg, injectKernel, program, extraConfig });
  if (preStart) await preStart({ sandbox, data, profile, program });
  fs.cpSync(path.join(UNPCK, 'resources/roost-qq'), program, { recursive: true });
  writePanelProgram(program, panelPort);
  writePanelFixture(sandbox, program, { frameworkPort, hostToken: hostCfg.token, panelPort });
  return { sandbox, data, profile, program, installation, workspace, apiPort: extPort,
    kernelMode: injectKernel ? 'injected' : 'builtin' };
}

function envOf(ctx) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) =>
    /^(?:PROCESSOR_.+|NUMBER_OF_PROCESSORS|ProgramData|(?:Common)?Program(?:Files(?:\(x86\))?|W6432)|SystemRoot|windir|SystemDrive|ComSpec|PATHEXT|OS)$/i.test(k)));
  return Object.assign(env, {
    PATH: [path.dirname(process.execPath), path.join(process.env.SystemRoot, 'System32'), process.env.SystemRoot].join(';'),
    TEMP: path.join(ctx.sandbox, 'temp'), TMP: path.join(ctx.sandbox, 'temp'),
    DSH_HOME: ctx.sandbox, HOME: ctx.sandbox, USERPROFILE: ctx.sandbox,
    XDG_CACHE_HOME: ctx.sandbox, XDG_CONFIG_HOME: ctx.sandbox, XDG_STATE_HOME: ctx.sandbox,
    APPDATA: path.join(ctx.sandbox, 'roaming'), LOCALAPPDATA: path.join(ctx.sandbox, 'local'),
    NARB_NATIVE_CACHE_DIR: path.join(ctx.sandbox, 'cache'),
    ROOST_HOME: ctx.program, DSH_ROOST_DATA: ctx.data,
    ROOST_DESKTOP_WORKSPACE_ROOT: ctx.workspace, ROOST_DESKTOP_DATA_ROOT: path.join(ctx.sandbox, 'data'),
    ROOST_DESKTOP_QQ_DIR: ctx.program,
    // 受管模式把 dsh-roost 钉死为安装包内置副本（app-boot installationOnlyPackage），
    // 注入被测内核时必须走非受管解析，profile/node_modules 里的副本才会被选中。
    ...(ctx.kernelMode === 'builtin' ? { ROOST_DESKTOP_MANAGED: '1' } : {}),
    DEEPSEEK_BASE_URL: 'http://127.0.0.1:18080/@roost-mock-live/mock/v1',
    DEEPSEEK_API_KEY: 'local-test-key', ROOST_MOCK_API_KEY: 'local-test-key',
    DSH_DESKTOP_DIAGNOSTIC_FILE: path.join(ctx.sandbox, 'diagnostic.txt'),
  });
}

const hostProcessOf = (profile, environment) => new DesktopHostProcess(EXE, RUNTIME_DIR, profile, {
  environment,
  primaryRuntime: path.join(RUNTIME, 'primary-runtime'),
  packageManager: { pnpm: path.join(TOOLS, 'pnpm/bin/pnpm.mjs'), nodeBin: path.join(TOOLS, 'node-v24.22.3-win-x64') },
});

const dshFetchOf = (ready) => {
  const authHeaders = { cookie: ready.authenticationCookie, 'sec-fetch-site': 'same-origin' };
  return (p, body) => fetch(new URL('/roost/api' + p, ready.url), {
    method: body ? 'POST' : 'GET', headers: { ...authHeaders, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(8000),
  }).then(async r => await r.json().catch(() => ({ error: `HTTP ${r.status}` }))).catch(e => ({ error: e.message }));
};

const sendMessageOf = (api) => async ({ kind, chatId, text, userId = 'matrix-member', name = '矩阵测试用户' }) =>
  api('/api/mock/message', { kind, groupId: kind === 'group' ? chatId : '', userId, userName: name, text });

async function waitForConnections(api) {
  const deadline = Date.now() + 50000;
  while (Date.now() < deadline) {
    const s = await api('/api/status');
    const connections = Number(s?.host?.connections || 0);
    if (connections > 0) return connections;
    await sleep(500);
  }
  throw new Error('dsh-roost did not connect to framework host protocol');
}

export async function startChainRuntime({ prefix = 'v040-matrix-', extraPatch = '', extraConfig = {},
  preStart = null, log = () => {}, extIds = [], apiPort = 0 } = {}) {
  const frameworkUrl = (process.env.FRAMEWORK_UI_URL || 'http://127.0.0.1:15299').replace(/\/+$/, '');
  const hostCfg = readHostToken();
  const api = apiOf(frameworkUrl);
  const frameworkChild = await ensureFrameworkMock(api);
  const ctx = await buildSandbox({ prefix, extraPatch, extraConfig, preStart, extIds, apiPort, hostCfg, log });
  const host = hostProcessOf(ctx.profile, envOf(ctx));
  const cleanup = async () => {
    await host.stop().catch(() => {});
    if (frameworkChild) try { frameworkChild.kill(); } catch {}
  };
  let ready;
  try {
    ready = await Promise.race([
      host.start(),
      new Promise((_, rej) => setTimeout(() => rej(new Error('host.start timeout 60s')), 60000)),
    ]);
    const start = await dshFetchOf(ready)('/setup/start', {});
    if (!start?.ok) throw new Error('setup/start failed: ' + JSON.stringify(start));
    log('setup/start ok');
    await waitForConnections(api);
  } catch (e) {
    await cleanup();
    throw e;
  }
  return { sandbox: ctx.sandbox, data: ctx.data, profile: ctx.profile, api,
    apiPort: ctx.apiPort, kernelMode: ctx.kernelMode,
    dshFetch: dshFetchOf(ready), sendMessage: sendMessageOf(api), stop: cleanup,
    hostCfg, manifest: readManifest() };
}
