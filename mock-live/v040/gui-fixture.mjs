/**
 * 0.4 桌面 GUI 隔离 fixture：让 Electron GUI 宿主也走「自己 fork 受管面板」的原生链路，
 * 但受管面板指向 harness 的 launcher（mock 模式 + roost-panel-session IPC + /api/host 到框架 6807）。
 *
 * 前置：0.4 源码 main.ts 需尊重外部 ROOST_DESKTOP_QQ_DIR（已改并重打包）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { prepareFixtureHome } from '../fixture.mjs';
import { UNPCK, FRAMEWORK_ROOT } from './common.mjs';

export function readFrameworkHost() {
  const cfg = JSON.parse(fs.readFileSync(path.join(FRAMEWORK_ROOT, 'config', 'bots', 'main.json'), 'utf8'));
  if (!cfg.host?.token) throw new Error('framework host token missing');
  return { token: cfg.host.token, port: Number(process.env.FRAMEWORK_HOST_PORT || cfg.host.port || 6807) };
}

export function prepareV040GuiFixture(fixtureHome, { withKernel = false } = {}) {
  const base = prepareFixtureHome(fixtureHome, { withKernel });
  const { env } = base;
  const hostCfg = readFrameworkHost();
  const program = path.join(fixtureHome, 'roost'); // 与 ROOST_HOME 同目录，verifyIdentity dirHash 一致
  fs.mkdirSync(program, { recursive: true });
  fs.cpSync(path.join(UNPCK, 'resources/roost-qq'), program, { recursive: true });

  const marker = path.join(fixtureHome, 'panel-session.txt');
  const direct = {
    state: { port: hostCfg.port, state: 'running' },
    cfg: { enabled: true, tokenSet: true },
  };
  fs.writeFileSync(path.join(program, 'panel-fixture.json'), JSON.stringify({
    globalCfg: { webui: { host: '127.0.0.1', port: 0, portTries: 1 } },
    marker, direct, displace: null,
  }), 'utf8');

  // 与 framework-host-chain-v040.mjs 同构的受管面板 launcher
  fs.writeFileSync(path.join(program, 'src/main.js'), `
import { appendFileSync, readFileSync } from 'node:fs'
import { startWebServer } from './web/server.js'
process.once('disconnect', () => process.exit(0))
globalThis.fetch = async () => { throw new Error('Offline fixture panel') }
const { globalCfg, direct, marker } = JSON.parse(readFileSync('panel-fixture.json', 'utf8'))
const bot = {
  id: 'main', name: 'Isolated bot', state: 'online', online: true, takenOver: false,
  cfg: { id: 'main', appId: '123456789', host: { enabled: true, port: ${hostCfg.port}, token: '${hostCfg.token}' } },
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

  const cfg = {
    roostHost: { enabled: true, url: `http://127.0.0.1:${hostCfg.port}`, token: hostCfg.token, transport: 'sse', autoStart: false },
    review: { enabled: false },
  };
  for (const rel of ['data/dsh-roost', 'roost-data']) {
    const d = path.join(fixtureHome, rel);
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'config.json'), JSON.stringify(cfg, null, 2), 'utf8');
  }
  Object.assign(env, {
    ROOST_HOME: program,
    ROOST_DESKTOP_QQ_DIR: program,
    ROOST_DESKTOP_MANAGED: '1',
    V040_PANEL_MARKER: marker,
  });
  return { ...base, program, marker, hostCfg };
}
