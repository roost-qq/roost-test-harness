#!/usr/bin/env node
/**
 * 持续同步最新开发版 dsh-roost 到测试底座 + 构造 ROOST_DESKTOP_KERNEL_ROOT 本地内核目录。
 * 保留独立版桌面集成专属文件；首次运行前自动归档独立版基线。
 */
import fs from 'node:fs';
import path from 'node:path';
import { HARNESS_ROOT, ROOST_DESKTOP, DSH_ROOST } from './lib/paths.js';

const TARGET = path.join(ROOST_DESKTOP, 'upstream', 'dsh-roost');
const ARCHIVE = 'D:/WorkBuddy/_archive/2026-12-22-dshroost测试框架/upstream-dsh-roost-1.4.13';
const KERNEL_ROOT = path.join(HARNESS_ROOT, 'fixture', 'kernel-root');
const EXCLUDE = new Set(['.git', 'node_modules']);

function listFiles(root) {
  const out = new Map();
  function walk(dir, rel) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (EXCLUDE.has(e.name) || e.name.startsWith('_tmp_')) continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p, r);
      else if (e.isFile()) out.set(r, p);
    }
  }
  if (fs.existsSync(root)) walk(root, '');
  return out;
}

function copyFile(src, dst) {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
}

function copyTreeDiff(srcRoot, dstRoot, existing) {
  let copied = 0;
  for (const [rel, src] of listFiles(srcRoot)) {
    const dst = path.join(dstRoot, rel.split('/').join(path.sep));
    if (!fs.existsSync(dst) || fs.statSync(dst).mtimeMs < fs.statSync(src).mtimeMs || !existing.has(rel)) {
      copyFile(src, dst);
      copied++;
    }
  }
  return copied;
}

function main() {
  if (!fs.existsSync(ARCHIVE)) {
    fs.mkdirSync(path.dirname(ARCHIVE), { recursive: true });
    fs.cpSync(TARGET, ARCHIVE, { recursive: true, force: false });
    console.log('archived standalone baseline ->', ARCHIVE);
  }
  const before = listFiles(TARGET);
  const dev = listFiles(DSH_ROOST);
  // 1. 增量同步开发版到独立版 upstream/dsh-roost（保留独立版独有文件）
  const synced = copyTreeDiff(DSH_ROOST, TARGET, new Set());
  // 2. 构造本地 kernel-root（真实复制，不用符号链接）
  const kernelPkg = path.join(KERNEL_ROOT, 'node_modules', 'dsh-roost');
  fs.mkdirSync(kernelPkg, { recursive: true });
  let kernelFiles = 0;
  for (const [rel, src] of listFiles(TARGET)) {
    const dst = path.join(kernelPkg, rel.split('/').join(path.sep));
    copyFile(src, dst);
    kernelFiles++;
  }
  fs.writeFileSync(path.join(KERNEL_ROOT, 'package.json'),
    JSON.stringify({ name: 'roost-test-kernel-root', private: true }, null, 2) + '\n', 'utf8');
  const manifest = JSON.parse(fs.readFileSync(path.join(kernelPkg, 'package.json'), 'utf8'));
  const required = ['package.json', 'cordis.patch.yml', 'src/host.js', 'client/client.js'];
  for (const f of required) {
    if (!fs.existsSync(path.join(kernelPkg, f.split('/').join(path.sep)))) {
      throw new Error(`kernel-root missing required file: ${f}`);
    }
  }
  console.log(JSON.stringify({
    ok: true,
    source: DSH_ROOST,
    target: TARGET,
    baselineFiles: before.size,
    devFiles: dev.size,
    synced,
    targetFiles: listFiles(TARGET).size,
    kernelRoot: KERNEL_ROOT,
    kernelFiles,
    version: manifest.version,
    archive: ARCHIVE,
  }, null, 2));
}

main();
