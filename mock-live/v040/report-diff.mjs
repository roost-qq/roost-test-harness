#!/usr/bin/env node
/**
 * 统一报告基线对比 CLI。
 * 用法：node mock-live/v040/report-diff.mjs <report.json> [baseline.json]
 * 退出码：新增 FAIL / 丢失步骤 → 1；否则 0。
 */
import { readReport, diffAgainstBaseline, BASELINE_FILE, SCHEMA } from './common.mjs';

const file = process.argv[2];
const baseFile = process.argv[3] || BASELINE_FILE;
if (!file) {
  console.error('usage: node mock-live/v040/report-diff.mjs <report.json> [baseline.json]');
  process.exit(2);
}
const report = readReport(file);
if (!report) {
  console.error('report missing:', file);
  process.exit(2);
}
if (report.schema !== SCHEMA) console.error('WARN: report.schema is not', SCHEMA, `(${report.schema})`);
const baseline = readReport(baseFile);
const diff = diffAgainstBaseline(report, baseline);
const regressed = diff.compared && (diff.newFailures.length > 0 || diff.removedSteps.length > 0);
console.log(JSON.stringify({
  report: file,
  baseline: baseFile,
  ok: report.ok,
  findings: report.findings || [],
  diff,
  gate: regressed ? 'FAIL' : 'PASS',
}, null, 2));
process.exitCode = regressed || !report.ok ? 1 : 0;
