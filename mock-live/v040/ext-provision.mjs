#!/usr/bin/env node
/**
 * 隔离沙箱的 dsh 扩展供给器：把指定 dsh-extension 真实安装进沙箱，
 * 并按 ext-patch.renderEntry 口径追加静态 mcp-<id> 受管块。
 * 只写 fixture/v040-* 沙箱，绝不触碰真实用户数据或四仓源码。
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { HARNESS, PLUGINS_ROOT } from './common.mjs';

export const KERNEL_DSH = path.join(HARNESS, 'fixture', 'kernel-root', 'node_modules', 'dsh-roost');
export const EXT_API_PORT = 17321;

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

export async function provisionExtensions({ data, profile, extIds = [], apiPort = EXT_API_PORT }) {
  if (!extIds.length) return { ids: [], apiPort: null, entries: [] };
  const { reg, patch } = await extModules();
  const entries = extIds.map(id => patch.renderEntry(id, {
    apiUrl: `http://127.0.0.1:${apiPort}/v1`,
    dir: data,
    roostDir: KERNEL_DSH,
  }));
  const registry = reg.createExtRegistry({ dir: data });
  for (const id of extIds) installExtFromIndex({ data, id, reg: registry });
  appendExtPatch(profile, entries);
  return { ids: extIds, apiPort, entries };
}
