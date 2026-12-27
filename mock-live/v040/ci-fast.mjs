#!/usr/bin/env node
/**
 * CI 快层（PR 秒级）：静态对账 + 清单校验 + 不变量 + 属性测试 + 黄金集核对。
 * 不依赖 0.4 exe / Electron / mock-live，可在 GitHub 托管 runner 跑。
 */
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { HARNESS, REPORTS, makeReport, flushReport } from './common.mjs';

const OUT = process.env.CHAIN_OUT || path.join(REPORTS, 'ci-fast.json');
const STEPS = [
  ['扩展矩阵（scope/路由/清单/两两）', 'v040/ext-matrix.mjs', 'ext-matrix.json', {}],
  ['常驻不变量（ACL/deny/试运行/id/secret）', 'v040/invariants.mjs', 'invariants.json', {}],
  ['属性测试 + pass^3', 'v040/property-test.mjs', 'property-test.json', {}],
  ['框架插件矩阵（清单/契约，跳过真实加载）', 'v040/plugin-matrix.mjs', 'plugin-matrix.json', { PLUGIN_MATRIX_SKIP_LIVE: '1' }],
  ['黄金集 golden-v1 核对（fast 层）', 'v040/golden-suite.mjs', 'golden-v1.json', { GOLDEN_LAYER: 'fast' }],
  ['扩展钩子状态回放', 'v040/evolution/hooks.mjs', 'hook-state.json', {}],
  ['扩展钩子接线变异', 'v040/evolution/hook-mutations.mjs', 'hook-mutations.json', {}],
];

const report = makeReport('ci-fast', { layer: 'fast' });
fs.mkdirSync(REPORTS, { recursive: true });
for (const [name, script, outName, extra] of STEPS) {
  const outFile = path.join(REPORTS, outName);
  // 本轮进程异常或未生成报告时，不能沿用上一次成功记录。
  fs.rmSync(outFile, { force: true });
  const r = spawnSync(process.execPath, [path.join(HARNESS, 'mock-live', script)], {
    cwd: HARNESS,
    env: { ...process.env, ...extra, CHAIN_OUT: outFile },
    encoding: 'utf8',
    timeout: 5 * 60 * 1000,
  });
  let ok = r.status === 0;
  let findings = [];
  try {
    const j = JSON.parse(fs.readFileSync(outFile, 'utf8'));
    ok = ok && j.ok === true;
    findings = j.findings || [];
  } catch { ok = false; findings = ['report missing or invalid']; }
  report.steps.push(`${ok ? 'PASS' : 'FAIL'} ${name}`);
  if (!ok) report.findings.push(`${name}: ${findings.join(',')}`);
}
report.ok = report.findings.length === 0;
flushReport(report, OUT);
console.log(JSON.stringify({ ok: report.ok, findings: report.findings, steps: report.steps, report: OUT }, null, 2));
process.exitCode = report.ok ? 0 : 1;
