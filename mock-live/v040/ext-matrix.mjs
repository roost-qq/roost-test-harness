#!/usr/bin/env node
/**
 * dsh 扩展矩阵（I-02 / I-03 / I-04 / I-05~I-07 的扩展侧）：
 * 复用 dsh-roost 自带 validateManifest / createExtRegistry / V1_ROUTES / V1_IMPLEMENTED_HOOKS，
 * 做清单、scope 四处同步、路由接线对账、两两兼容与安装/卸载隔离。
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  HARNESS, PLUGINS_ROOT, DSH_ROOT, makeReport, flushReport, check, stage,
} from './common.mjs';

const OUT = process.env.CHAIN_OUT || process.env.EXT_MATRIX_OUT || path.join(HARNESS, 'reports', 'ext-matrix.json');
const log = stage('ext-matrix');
const report = makeReport('ext-matrix', { categories: {} });
const from = (p) => import(pathToFileURL(p).href);
const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));

async function main() {
  try {
    const idx = readJson(path.join(PLUGINS_ROOT, 'index.json'));
    const registryMod = await from(path.join(DSH_ROOT, 'src', 'ext-registry.js'));
    const apiV1 = await from(path.join(DSH_ROOT, 'src', 'api-v1.js'));
    const {
      validateManifest, createExtRegistry, EXT_ALLOWED_SCOPES, EXT_SENSITIVE_SCOPES,
      extensionsDir, normalizeScopes,
    } = registryMod;
    const { V1_ROUTES, V1_IMPLEMENTED_HOOKS, V1_SCOPES, isRouteImplemented } = apiV1;
    const extensions = (idx.plugins || []).filter(p => p.kind === 'dsh-extension');
    report.categories = { extensions: extensions.length, routes: Object.keys(V1_ROUTES).length, hooks: V1_IMPLEMENTED_HOOKS.length };

    // 1) scope 四处同步 + 路由接线对账
    const badScopes = [...V1_SCOPES, ...Object.values(V1_ROUTES).map(r => r.scope).filter(Boolean)]
      .filter(s => !EXT_ALLOWED_SCOPES.includes(s));
    check(report, 'scope_four_way_sync', badScopes.length === 0,
      `V1_SCOPES=${V1_SCOPES.length}, disallowed=${badScopes.join(',')}`, log);
    const unimplemented = Object.entries(V1_ROUTES)
      .filter(([k, r]) => r.hook && !isRouteImplemented(k)).map(([k]) => k);
    const orphanHooks = V1_IMPLEMENTED_HOOKS.filter(h => !Object.values(V1_ROUTES).some(r => r.hook === h));
    check(report, 'v1_route_contract', unimplemented.length === 0 && orphanHooks.length === 0,
      `unimplemented=${unimplemented.join(',')}, orphanHooks=${orphanHooks.join(',')}`, log);

    // 2) 逐扩展清单 / 密钥 / scope / 入口检查
    const seenNames = new Map();
    for (const p of extensions) {
      const dir = path.join(PLUGINS_ROOT, p.path);
      const pj = path.join(dir, 'plugin.json');
      if (!fs.existsSync(pj)) { check(report, `manifest_${p.id}`, false, 'missing plugin.json', log); continue; }
      const j = readJson(pj);
      const v = validateManifest(j, { expectedId: p.id });
      const issues = v.ok ? [] : [...v.errors];
      if (String(j.version) !== String(p.version)) issues.push('version mismatch with index');
      if (!fs.existsSync(path.join(dir, j.args?.[0] || 'server.mjs'))) issues.push('missing server entry');
      if (j.ui?.page && !fs.existsSync(path.join(dir, j.ui.page))) issues.push('missing ui.page');
      check(report, `manifest_${p.id}`, issues.length === 0, issues.join('; ') || `v${p.version}`, log);

      const secretDefaults = Object.entries(j.config || {})
        .filter(([, spec]) => spec?.secret === true && spec.default !== undefined)
        .map(([k]) => k);
      check(report, `secret_${p.id}`, secretDefaults.length === 0, secretDefaults.join(',') || 'no plaintext secret default', log);

      const allowed = normalizeScopes(p.scopes || j.scopes || []);
      const bad = allowed.filter(s => !EXT_ALLOWED_SCOPES.includes(s));
      const sensitive = allowed.filter(s => EXT_SENSITIVE_SCOPES.includes(s));
      check(report, `scope_${p.id}`, bad.length === 0,
        `scopes=${allowed.length}${bad.length ? ', disallowed=' + bad.join(',') : ''}${sensitive.length ? ', sensitive=' + sensitive.join(',') : ''}`, log);

      const srv = j.serverName || p.id;
      if (seenNames.has(srv)) check(report, `pairwise_${p.id}`, false, `serverName collision with ${seenNames.get(srv)}`, log);
      else { seenNames.set(srv, p.id); check(report, `pairwise_${p.id}`, true, `serverName=${srv}`, log); }
    }

    // 3) 隔离 registry：真实 install → list → 两两兼容 → remove 卸载隔离
    const sandbox = path.join(HARNESS, 'fixture', `ext-matrix-${Date.now()}`);
    const extRoot = extensionsDir(sandbox);
    fs.mkdirSync(extRoot, { recursive: true });
    let installed = 0;
    for (const p of extensions) {
      const src = path.join(sandbox, '_src', p.id);
      fs.mkdirSync(src, { recursive: true });
      fs.cpSync(path.join(PLUGINS_ROOT, p.path), src, { recursive: true });
      fs.writeFileSync(path.join(src, '.source.json'), JSON.stringify({ id: p.id, version: p.version }));
    }
    const reg = createExtRegistry({ dir: sandbox });
    for (const p of extensions) {
      const r = reg.install(path.join(sandbox, '_src', p.id), { source: { id: p.id } });
      if (r.ok) installed += 1;
      else check(report, `install_${p.id}`, false, r.reason, log);
    }
    const list = reg.list();
    const problems = reg.problems();
    check(report, 'registry_install_all', installed === extensions.length && list.length === extensions.length,
      `installed=${installed}/${extensions.length}, listed=${list.length}`, log);
    check(report, 'registry_problems_zero', problems.length === 0, `problems=${problems.length}`, log);

    let pairConflicts = 0;
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        const a = list[i], b = list[j];
        if (a.id === b.id || (a.manifest?.serverName && a.manifest.serverName === b.manifest?.serverName)) pairConflicts += 1;
      }
    }
    check(report, 'pairwise_registry', pairConflicts === 0, `pairs=${list.length * (list.length - 1) / 2}, conflicts=${pairConflicts}`, log);

    const victim = list[0]?.id;
    if (victim) {
      const rm = reg.remove(victim, { force: true });
      const after = reg.list().find(x => x.id === victim);
      check(report, 'registry_unload_isolation', rm.ok && !after && reg.list().length === list.length - 1,
        `victim=${victim}, ok=${rm.ok}, remaining=${reg.list().length}`, log);
    }
    report.ok = report.findings.length === 0;
    flushReport(report, OUT);
    console.log(JSON.stringify({ ok: report.ok, findings: report.findings, steps: report.steps.length, report: OUT }, null, 2));
    process.exitCode = report.ok ? 0 : 1;
  } catch (e) {
    report.findings.push('exception: ' + e.message);
    flushReport(report, OUT);
    console.error('EXT-MATRIX ERROR:', e.stack || e.message);
    process.exitCode = 1;
  }
}
main().then(() => process.exit(process.exitCode || 0));
