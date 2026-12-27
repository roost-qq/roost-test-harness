#!/usr/bin/env node
/**
 * 隔离沙箱的 dsh 扩展供给器：把指定 dsh-extension 真实安装进沙箱，
 * 并按 ext-patch.renderEntry 口径追加静态 mcp-<id> 受管块。
 * 只写 fixture/v040-* 沙箱，绝不触碰真实用户数据或四仓源码。
 */
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { HARNESS, PLUGINS_ROOT } from './common.mjs';

export const KERNEL_DSH = path.join(HARNESS, 'fixture', 'kernel-root', 'node_modules', 'dsh-roost');
/** 兼容既有调用方（real-probe）导出的默认端口；实际分配走 allocateExtApiPort 动态探测 */
export const EXT_API_PORT = 17321;
const EXT_PORT_SCAN = 100;

function tryBind(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', () => resolve(null));
    srv.listen({ host: '127.0.0.1', port, exclusive: true }, () => {
      const actual = srv.address().port;
      srv.close(() => resolve(actual));
    });
  });
}

function portOf(value) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : 0;
}

async function firstFreePort(candidates) {
  for (const p of candidates) {
    if (!p) continue;
    const bound = await tryBind(p);
    if (bound) return bound;
  }
  return null;
}

function scanPorts(exclude) {
  const out = [];
  for (let p = EXT_API_PORT; p < EXT_API_PORT + EXT_PORT_SCAN; p++) {
    if (!exclude.includes(p)) out.push(p);
  }
  return out;
}

/**
 * 分配扩展 API / 宿主 webserver 共用的空闲端口：
 * 显式 preferred > 环境变量 ROOST_EXT_API_PORT（可用时）> 17321 起顺序探测 > 系统分配。
 * 返回的端口必须同时写入 mockPatch 的 webserver.port 与扩展 apiUrl。
 */
export async function allocateExtApiPort(preferred = 0) {
  const explicit = [...new Set([portOf(preferred), portOf(process.env.ROOST_EXT_API_PORT)].filter(Boolean))];
  const port = await firstFreePort([...explicit, ...scanPorts(explicit), 0]);
  if (!port) throw new Error('no free port available for extension API');
  return port;
}

function pluginPathOf(id) {
  const idx = JSON.parse(fs.readFileSync(path.join(PLUGINS_ROOT, 'index.json'), 'utf8'));
  const p = (idx.plugins || []).find(x => x.id === id && x.kind === 'dsh-extension');
  if (!p) throw new Error(`dsh-extension not found: ${id}`);
  return path.join(PLUGINS_ROOT, p.path);
}

async function extModules() {
  const reg = await import(pathToFileURL(path.join(KERNEL_DSH, 'src', 'ext-registry.js')).href);
  const patch = await import(pathToFileURL(path.join(KERNEL_DSH, 'src', 'ext-patch.js')).href);
  return { reg, patch };
}

export function installExtFromIndex({ data, id, reg }) {
  const src = path.join(data, '_ext-src', id);
  fs.mkdirSync(src, { recursive: true });
  fs.cpSync(pluginPathOf(id), src, { recursive: true });
  fs.writeFileSync(path.join(src, '.source.json'), JSON.stringify({ id }), 'utf8');
  const r = reg.install(src, { source: { id } });
  if (!r.ok) throw new Error(`ext install ${id} failed: ${r.reason}`);
  return reg.pathOf(id);
}

export function removeExtFromSandbox({ data, id, reg }) {
  return reg.remove(id, { force: true });
}

export function appendExtPatch(profile, entries) {
  const block = ['- insert:', ...entries].join('\n');
  fs.appendFileSync(path.join(profile, 'cordis.patch.yml'), '\n' + block + '\n', 'utf8');
  return block;
}

export async function provisionExtensions({ data, profile, extIds = [], apiPort = 0 }) {
  if (!extIds.length) return { ids: [], apiPort: null, entries: [] };
  const port = Number.isInteger(apiPort) && apiPort > 0 ? apiPort : await allocateExtApiPort();
  const { reg, patch } = await extModules();
  const entries = extIds.map(id => patch.renderEntry(id, {
    apiUrl: `http://127.0.0.1:${port}/v1`,
    dir: data,
    roostDir: KERNEL_DSH,
  }));
  const registry = reg.createExtRegistry({ dir: data });
  for (const id of extIds) installExtFromIndex({ data, id, reg: registry });
  appendExtPatch(profile, entries);
  return { ids: extIds, apiPort: port, entries };
}
