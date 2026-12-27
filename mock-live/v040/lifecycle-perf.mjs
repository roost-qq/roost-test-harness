#!/usr/bin/env node
/**
 * 生命周期与性能预算（P4-I19 / I20）：
 * 装/卸/重装 N 次循环（目录、registry、api-clients.json scope 回收），
 * 0.4 GUI 多周期切换耗时中位数 + JS 堆稳态比较。
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  HARNESS, PLUGINS_ROOT, DSH_ROOT, REPORTS, makeReport, flushReport, check, stage, sleep, killElectronTree,
} from './common.mjs';
import { openGui } from './ux-audit.mjs';

const OUT = process.env.CHAIN_OUT || path.join(REPORTS, 'lifecycle-perf.json');
const log = stage('lifecycle-perf');
const report = makeReport('lifecycle-perf', { metrics: {} });
const from = (p) => import(pathToFileURL(p).href);
const median = (a) => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)] || 0; };

async function runLifecycle() {
  const { createExtRegistry, createClientStore, createExtSecrets, extensionsDir } =
    await from(path.join(DSH_ROOT, 'src', 'ext-registry.js'));
  const { CLIENTS_FILE } = await from(path.join(DSH_ROOT, 'src', 'ext-registry.js'));
  const dir = path.join(HARNESS, 'fixture', `lifecycle-${Date.now()}`);
  const src = path.join(dir, '_src', 'demo-ext');
  fs.mkdirSync(src, { recursive: true });
  fs.cpSync(path.join(PLUGINS_ROOT, 'plugins', 'demo-ext'), src, { recursive: true });
  fs.writeFileSync(path.join(src, '.source.json'), JSON.stringify({ id: 'demo-ext', version: '0.1.1' }));

  const clientStore = createClientStore({ dir });
  const secrets = createExtSecrets({ dir });
  const reg = createExtRegistry({ dir, clientStore, secrets });
  const rounds = 3;
  const traces = [];
  for (let i = 0; i < rounds; i++) {
    const inst = reg.install(src, { source: { id: 'demo-ext' } });
    const loaded = reg.list().length;
    const rm = reg.remove('demo-ext', { force: true });
    const left = reg.list().length;
    const problems = reg.problems().length;
    const clients = clientStore.list().filter(c => c.id === 'demo-ext' || c.id === 'ext:demo-ext').length;
    const dirs = fs.existsSync(extensionsDir(dir)) ? fs.readdirSync(extensionsDir(dir)).filter(x => !x.startsWith('.')) : [];
    traces.push({ round: i + 1, installOk: inst.ok, removeOk: rm.ok, loaded, left, problems, clients, leftoverDirs: dirs.length });
  }
  const clean = traces.every(t => t.installOk && t.removeOk && t.loaded === 1 && t.left === 0
    && t.problems === 0 && t.clients === 0 && t.leftoverDirs === 0);
  check(report, 'install_uninstall_cycles', clean, JSON.stringify(traces), log);
  const clientsFile = path.join(dir, CLIENTS_FILE);
  check(report, 'api_clients_scope_no_leak', !fs.existsSync(clientsFile) || clientStore.list().length === 0,
    `clients=${clientStore.list().length}`, log);
  report.cases.lifecycle = traces;
}

async function runPerf() {
  const { electron, page } = await openGui();
  try {
    const samples = [];
    const heaps = [];
    for (let i = 0; i < 3; i++) {
      const t0 = Date.now();
      const sess = page.getByText('会话', { exact: true }).first();
      if (await sess.isVisible().catch(() => false)) await sess.click().catch(() => {});
      const btn = page.getByText('新会话', { exact: true }).first();
      if (await btn.isVisible().catch(() => false)) await btn.click().catch(() => {});
      await page.locator('[data-composer-input="true"]').first().waitFor({ timeout: 10000 });
      samples.push(Date.now() - t0);
      const heap = await page.evaluate(() => performance.memory?.usedJSHeapSize || 0);
      if (heap) heaps.push(heap);
      await sleep(300);
    }
    const p50 = median(samples);
    report.metrics.switchMs = samples;
    report.metrics.switchMedianMs = p50;
    report.metrics.jsHeapSamples = heaps;
    const heapGrowth = heaps.length >= 2 ? (Math.max(...heaps) - Math.min(...heaps)) / Math.max(1, Math.min(...heaps)) : 0;
    report.metrics.jsHeapGrowth = +heapGrowth.toFixed(3);
    check(report, 'gui_switch_budget', p50 < 10000, `p50=${p50}ms, samples=${samples.join(',')}`, log);
    check(report, 'gui_heap_steady', heapGrowth < 0.25, `growth=${(heapGrowth * 100).toFixed(1)}%`, log);
  } finally {
    await Promise.race([electron.close().catch(() => {}), sleep(3000)]);
    killElectronTree(electron);
  }
}

async function main() {
  try {
    await runLifecycle();
    await runPerf();
    report.ok = report.findings.length === 0;
    flushReport(report, OUT);
    console.log(JSON.stringify({ ok: report.ok, findings: report.findings, metrics: report.metrics, report: OUT }, null, 2));
    process.exitCode = report.ok ? 0 : 1;
  } catch (e) {
    report.findings.push('exception: ' + e.message);
    flushReport(report, OUT);
    console.error('LIFECYCLE ERROR:', e.stack || e.message);
    process.exitCode = 1;
  }
}
main().then(() => setTimeout(() => process.exit(process.exitCode || 0), 500).unref());
