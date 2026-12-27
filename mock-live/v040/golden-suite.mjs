#!/usr/bin/env node
/**
 * 黄金集门禁（P2-I09）：按 golden-v1/cases.json 逐条核对对应套件的实时报告断言。
 * 用法：node mock-live/v040/golden-suite.mjs [--run]
 *   --run：先重跑核心套件再核对；默认使用 reports/ 下最新产物（适合 PR 快层）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HARNESS, REPORTS, makeReport, flushReport, check, stage, stepStatus } from './common.mjs';

const OUT = process.env.CHAIN_OUT || path.join(REPORTS, 'golden-v1.json');
const CASES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'golden-v1', 'cases.json');
const log = stage('golden-v1');
const report = makeReport('golden-v1');

const SUITE_FILE = {
  'framework-host-chain-v040': 'framework-host-chain-v040.json',
  'invariants': 'invariants.json',
  'ext-matrix': 'ext-matrix.json',
  'plugin-matrix': 'plugin-matrix.json',
  'fault-injection': 'fault-injection.json',
  'dsh-full-chain': 'dsh-full-chain.json',
};

function suiteSteps(suite) {
  const f = path.join(REPORTS, SUITE_FILE[suite] || '');
  if (!SUITE_FILE[suite] || !fs.existsSync(f)) return null;
  const j = JSON.parse(fs.readFileSync(f, 'utf8'));
  const steps = [...(j.steps || [])];
  if (suite === 'dsh-full-chain') {
    steps.push(`${(j.uiCases || []).filter(c => c.ok).length === 9 ? 'PASS' : 'FAIL'} ui_pass_9_of_9`);
    steps.push(`${(j.protocolCases || []).filter(c => c.ok).length === 15 ? 'PASS' : 'FAIL'} protocol_pass_15_of_15`);
  }
  return steps;
}

async function main() {
  const spec = JSON.parse(fs.readFileSync(CASES, 'utf8'));
  const FAST_SUITES = new Set(['invariants', 'ext-matrix', 'plugin-matrix']);
  const onlyFast = process.env.GOLDEN_LAYER === 'fast';
  const cases = spec.cases.filter(c => !onlyFast || FAST_SUITES.has(c.sourceSuite));
  report.meta = { version: spec.version, created: spec.created, layer: onlyFast ? 'fast' : 'full', cases: cases.length };
  const cache = new Map();
  for (const c of cases) {
    if (!cache.has(c.sourceSuite)) cache.set(c.sourceSuite, suiteSteps(c.sourceSuite));
    const steps = cache.get(c.sourceSuite);
    if (!steps) {
      check(report, `${c.id}_${c.sourceSuite}`, Boolean(c.optional),
        c.optional ? 'optional regression not run' : 'missing suite report', log);
      continue;
    }
    // 用 stepStatus（FAIL 优先）而非原始 steps.find，避免同键 PASS 掩盖 FAIL
    const statuses = stepStatus({ steps });
    const hit = Object.entries(statuses).find(([k, v]) => v === 'PASS' && k.startsWith(c.assertion));
    check(report, `${c.id}_${c.assertion}`, Boolean(hit), `${c.sourceSuite}: ${c.assertion}`, log);
  }
  report.ok = report.findings.length === 0;
  flushReport(report, OUT);
  console.log(JSON.stringify({ ok: report.ok, findings: report.findings, steps: report.steps.length, report: OUT }, null, 2));
  process.exitCode = report.ok ? 0 : 1;
}
main().catch(e => { console.error('GOLDEN ERROR:', e.stack || e.message); process.exitCode = 1; });
