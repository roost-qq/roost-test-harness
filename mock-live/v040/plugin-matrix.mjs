#!/usr/bin/env node
/**
 * 框架插件矩阵（I-01 / I-04 / I-05~I-07 的一部分）：
 * 清单校验 → hash 对账 → testkit 契约（拦截外网）→ --mock 真实宿主加载 → 卸载/热重载隔离。
 * 对象：douluo/qq-bot-roost-plugins/index.json 中的框架插件（非 dsh-extension）。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { spawn, execFileSync } from 'node:child_process';
import {
  HARNESS, PLUGINS_ROOT, FRAMEWORK_ROOT, makeReport, flushReport, check, stage, sleep,
} from './common.mjs';

const OUT = process.env.CHAIN_OUT || process.env.PLUGIN_MATRIX_OUT || path.join(HARNESS, 'reports', 'plugin-matrix.json');
const log = stage('plugin-matrix');
const report = makeReport('plugin-matrix', { categories: {} });
const fetchOriginal = globalThis.fetch;

const importFrom = (p) => import(pathToFileURL(p).href);

function readJson(p) { return JSON.parse(fs.readFileSync(p, 'utf8')); }

/** 与 ci.yml 换行符检查同口径：查 git 索引而不是工作区（Windows core.autocrlf 会产生假 CRLF） */
function indexedCrLf(relPath) {
  try {
    const out = execFileSync('git', ['-C', PLUGINS_ROOT, 'grep', '--cached', '-Il', '\r', '--', relPath], { encoding: 'utf8' });
    return out.trim() || null;
  } catch { return null; }
}

// 与 plugins/scripts/hashdir.mjs algo2 常量同步；只算 git tracked 文件，对齐 CI 干净检出
const HASH_SKIP_DIRS = new Set(['node_modules', '.venv', 'venv', '__pycache__', '.git', '.idea', '.vscode', 'deps', 'shots']);
const HASH_SKIP_FILES = new Set(['.deps.json', '.DS_Store', 'Thumbs.db', 'ui-data.json', 'qr.png',
  'cookie.txt', 'replies.json', 'replied.json', 'seen.json']);
async function hashTracked(relPath) {
  const out = execFileSync('git', ['-C', PLUGINS_ROOT, 'ls-files', '-z', '--', relPath]);
  const prefix = relPath.replace(/\/+$/, '') + '/';
  const files = out.toString('utf8').split('\0').filter(Boolean)
    .map(f => f.slice(prefix.length))
    .filter(rel => {
      const parts = rel.split('/');
      if (parts.some(p => HASH_SKIP_DIRS.has(p))) return false;
      const base = parts[parts.length - 1].toLowerCase();
      if (HASH_SKIP_FILES.has(base) || base.endsWith('.md') || /^(license|licence|copying)(\.[a-z0-9]+)?$/.test(base)) return false;
      return true;
    }).sort();
  const h = crypto.createHash('sha256');
  for (const rel of files) {
    const buf = fs.readFileSync(path.join(PLUGINS_ROOT, relPath, rel));
    const norm = buf.includes(0) || !buf.includes(0x0d)
      ? buf : Buffer.from(buf.toString('latin1').replace(/\r\n/g, '\n'), 'latin1');
    h.update(rel); h.update('\0'); h.update(String(norm.length)); h.update('\0'); h.update(norm); h.update('\0');
  }
  return h.digest('hex');
}

function collectCommands(plugin, ctx) {
  // 只测 setup() 实际注册的命令；index.json 的 commands 含子命令/关键词，不是注册命令表
  return [...new Set(ctx.__commands?.keys() || [])];
}

async function runContract(plugins, testkit) {
  const { makeCtx, makeMsg, runCommand } = testkit;
  let blocked = 0;
  globalThis.fetch = async (input, init) => {
    const u = String(typeof input === 'string' ? input : input?.url || '');
    if (!/^https?:\/\/127\.0\.0\.1(?::|\/|$)/i.test(u)) {
      blocked += 1;
      throw new Error(`BLOCKED_EXTERNAL_FETCH ${u.slice(0, 120)}`);
    }
    return fetchOriginal(input, init);
  };
  try {
    for (const p of plugins) {
      const dir = path.join(PLUGINS_ROOT, p.path);
      const entry = path.join(dir, 'index.js');
      if (!fs.existsSync(entry)) {
        check(report, `contract_${p.id}`, false, 'missing index.js', log);
        continue;
      }
      let plugin = null, err = null;
      try {
        const m = await importFrom(entry);
        plugin = m.default || m;
      } catch (e) { err = e; }
      if (err || typeof plugin?.setup !== 'function') {
        check(report, `contract_${p.id}`, false, `import/setup: ${String(err?.message || typeof plugin?.setup).slice(0, 160)}`, log);
        continue;
      }
      const ctx = makeCtx({ id: p.id });
      let setupErr = null;
      ctx.__setup = true; // 与 testkit.runCommand 保持一致，避免二次 setup 导致工具重复注册
      try { await plugin.setup(ctx); } catch (e) { setupErr = e; }
      const cmds = collectCommands(plugin, ctx);
      if (setupErr) {
        check(report, `contract_${p.id}`, false, `setup threw: ${String(setupErr.message).slice(0, 160)}`, log);
        continue;
      }
      // 清单 commands 与插件自声明 commands 对账（清单里含子命令/关键词时以插件声明为准）
      if (Array.isArray(plugin.commands) && Array.isArray(p.commands)
          && JSON.stringify([...plugin.commands].sort()) !== JSON.stringify([...p.commands].sort())) {
        check(report, `commands_manifest_${p.id}`, false, 'index.commands != plugin.commands', log);
      }
      let bad = null;
      for (const cmd of cmds.slice(0, 6)) {
        try {
          const r = await runCommand(plugin, cmd, { ctx, content: `/${cmd}` });
          const replies = (r.replies || []).map(x => String(x?.content ?? x)).join(' | ');
          if (replies.includes('[object Promise]')) { bad = `async [object Promise] on /${cmd}`; break; }
          if (Object.prototype.toString.call(ctx.config) === '[object Promise]') { bad = 'async ctx.config'; break; }
        } catch (e) {
          const m = String(e?.message || '');
          // 外部网络/缺凭据/缺参数是 mock 环境下的预期业务拒绝，不算契约破坏
          if (/BLOCKED_EXTERNAL_FETCH|缺|需要|参数|apiKey|token|未配置|cookie/i.test(m)) continue;
          if (!bad) bad = `/${cmd} threw ${m.slice(0, 160)}`;
        }
      }
      check(report, `contract_${p.id}`, !bad, bad || `cmds=${cmds.slice(0, 6).join(',')}`, log);
    }
  } finally {
    globalThis.fetch = fetchOriginal;
  }
  report.metrics.blockedExternalFetches = blocked;
}

async function api(port, p, body) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}${p}`, {
      method: body ? 'POST' : 'GET',
      headers: body ? { 'content-type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(5000),
    });
    return await r.json().catch(() => null);
  } catch { return null; }
}

async function runLiveLoad(frameworkPlugins) {
  const port = Number(process.env.FRAMEWORK_MATRIX_PORT || 15301);
  const fixture = path.join(HARNESS, 'fixture', `plugin-matrix-${Date.now()}`);
  // 框架 DIRS.plugins = path.join(ROOT, 'plugins') 跟源码根走，不跟 ROOST_HOME 走；
  // 因此复制一份隔离框架源码到 fixture，避免污染 douluo/bot。
  const fwCopy = path.join(fixture, 'framework');
  const pluginsDir = path.join(fwCopy, 'plugins');
  fs.mkdirSync(pluginsDir, { recursive: true });
  fs.cpSync(FRAMEWORK_ROOT, fwCopy, {
    recursive: true,
    filter: src => !['.git', 'node_modules', 'test', 'docs', 'plugins'].includes(path.basename(src)),
  });
  for (const p of frameworkPlugins) {
    fs.cpSync(path.join(PLUGINS_ROOT, p.path), path.join(pluginsDir, p.id), { recursive: true });
  }
  const env = { ...process.env, ROOST_WEBUI_PORT: String(port), ROOST_HOME: fixture, DSH_HOME: fixture };
  const child = spawn(process.execPath, ['src/main.js', '--mock', '--serve', '--no-open'], {
    cwd: fwCopy, env, stdio: 'ignore', windowsHide: true,
  });
  try {
    let st = null;
    for (let i = 0; i < 60; i++) {
      st = await api(port, '/api/status');
      if (st?.mock === true) break;
      await sleep(1000);
    }
    check(report, 'live_host_boot', st?.mock === true, `status=${JSON.stringify(st?.mock)}`, log);
    if (st?.mock !== true) return;

    const list = await api(port, '/api/plugins');
    const items = Array.isArray(list) ? list : (list?.plugins || list?.items || []);
    const loaded = new Set(items.map(x => x?.id || x?.name));
    const missing = frameworkPlugins.map(p => p.id).filter(id => !loaded.has(id));
    check(report, 'live_load_all', missing.length === 0,
      `loaded=${items.length}/${frameworkPlugins.length}, missing=${missing.slice(0, 10).join(',')}`, log);
    report.cases.liveLoad = { count: items.length, missing };

    // 卸载 → rescan → 恢复 隔离验证
    const victim = frameworkPlugins.find(p => loaded.has(p.id) && p.commands?.length)?.id;
    if (!victim) { check(report, 'live_unload_isolation', false, 'no loaded plugin with commands to test', log); return; }
    const vdir = path.join(pluginsDir, victim);
    const vbackup = path.join(fixture, '_backup_' + victim);
    fs.cpSync(vdir, vbackup, { recursive: true });
    fs.rmSync(vdir, { recursive: true, force: true });
    await api(port, '/api/plugins/rescan', {});
    await sleep(1200);
    const afterUnload = await api(port, '/api/plugins');
    const unloadedItems = Array.isArray(afterUnload) ? afterUnload : (afterUnload?.plugins || afterUnload?.items || []);
    const unloadedIds = new Set(unloadedItems.map(x => x?.id || x?.name));
    const alive = await api(port, '/api/status');
    const okUnload = !unloadedIds.has(victim) && loaded.size - unloadedIds.size <= 1 && alive?.mock === true;
    check(report, 'live_unload_isolation', okUnload,
      `victim=${victim}, before=${loaded.size}, after=${unloadedIds.size}, hostAlive=${alive?.mock === true}`, log);

    fs.cpSync(vbackup, vdir, { recursive: true });
    await api(port, '/api/plugins/rescan', {});
    await sleep(1200);
    const afterReload = await api(port, '/api/plugins');
    const reloadedIds = new Set((Array.isArray(afterReload) ? afterReload : (afterReload?.plugins || afterReload?.items || [])).map(x => x?.id || x?.name));
    check(report, 'live_reload_restore', reloadedIds.has(victim) && reloadedIds.size === loaded.size,
      `victim=${victim}, restored=${reloadedIds.has(victim)}, count=${reloadedIds.size}/${loaded.size}`, log);
  } finally {
    try { child.kill(); } catch {}
  }
}

async function main() {
  try {
    const idx = readJson(path.join(PLUGINS_ROOT, 'index.json'));
    const plugins = idx.plugins || [];
    const { EXT_ALLOWED_SCOPES } = await importFrom(path.join(FRAMEWORK_ROOT, '..', 'dsh-roost', 'src', 'ext-registry.js')).catch(() => ({}));
    const testkit = await importFrom(path.join(FRAMEWORK_ROOT, 'src', 'plugin', 'testkit.js'));

    const byCommand = new Map();
    for (const p of plugins) for (const c of (p.commands || [])) {
      if (!byCommand.has(c)) byCommand.set(c, []);
      byCommand.get(c).push(p.id);
    }
    const framework = [], extensions = [];
    report.categories = { total: plugins.length, framework: 0, extension: 0 };
    for (const p of plugins) {
      if (p.kind === 'dsh-extension') extensions.push(p); else framework.push(p);
    }
    report.categories.framework = framework.length;
    report.categories.extension = extensions.length;

    for (const p of plugins) {
      const dir = path.join(PLUGINS_ROOT, p.path);
      const issues = [];
      if (!/^[a-z][a-z0-9-]{1,31}$/.test(p.id || '')) issues.push('bad id');
      if (!/^\d+\.\d+\.\d+/.test(p.version || '')) issues.push('bad version');
      if (!p.frameworkVersion) report.metrics.missingFrameworkVersion = (report.metrics.missingFrameworkVersion || 0) + 1;
      if (!fs.existsSync(dir)) issues.push('missing path');
      else {
        const crlf = indexedCrLf(p.path);
        if (crlf) issues.push('CRLF(index) ' + crlf);
        if (p.sha256_v2) {
          const got = await hashTracked(p.path);
          if (got !== p.sha256_v2) issues.push('sha256_v2 mismatch');
        }
      }
      for (const c of (p.commands || [])) if ((byCommand.get(c) || []).length > 1) issues.push('command collision ' + c);
      if (p.kind === 'dsh-extension') {
        const pj = path.join(dir, 'plugin.json');
        if (!fs.existsSync(pj)) issues.push('missing plugin.json');
        else {
          const j = readJson(pj);
          if (j.id !== p.id || String(j.version) !== String(p.version) || j.kind !== 'dsh-extension') issues.push('plugin.json/index mismatch');
          if (EXT_ALLOWED_SCOPES && (p.scopes || []).some(s => !EXT_ALLOWED_SCOPES.includes(s))) issues.push('scope not allowed');
          for (const [k, v] of Object.entries(j.config || {})) {
            if (v?.secret === true && v.default !== undefined) issues.push(`secret default on ${k}`);
          }
        }
      }
      check(report, `manifest_${p.id}`, issues.length === 0, issues.join('; ') || `v${p.version}`, log);
    }

    await runContract(framework.filter(p => (p.runtime || 'node') === 'node'), testkit);
    if (process.env.PLUGIN_MATRIX_SKIP_LIVE === '1') {
      report.metrics.skippedLiveLoad = true;
      log('SKIP live host load (fast layer)');
    } else {
      await runLiveLoad(framework);
    }
    report.ok = report.findings.length === 0;
    flushReport(report, OUT);
    console.log(JSON.stringify({ ok: report.ok, findings: report.findings, steps: report.steps.length, report: OUT }, null, 2));
    process.exitCode = report.ok ? 0 : 1;
  } catch (e) {
    report.findings.push('exception: ' + e.message);
    flushReport(report, OUT);
    console.error('PLUGIN-MATRIX ERROR:', e.stack || e.message);
    process.exitCode = 1;
  }
}
main().then(() => process.exit(process.exitCode || 0));
