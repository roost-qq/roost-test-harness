#!/usr/bin/env node
/**
 * 安全、隐私与可诊断性（P4-I21 / I22）：
 * 运行时凭据泄露扫描（抓包/日志/报告）、失败响应可诊断性、Electron Fuses / ASAR 完整性、无日志 catch 指标。
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { HARNESS, DSH_ROOT, UNPCK, REPORTS, makeReport, flushReport, check, stage } from './common.mjs';

const OUT = process.env.CHAIN_OUT || path.join(REPORTS, 'security-audit.json');
const BASE = path.join(HARNESS, 'fixture', 'asar-baseline.json');
const log = stage('security-audit');
const report = makeReport('security-audit', { cases: {} });

// 只匹配「真实凭据形态」，不含 local-test-key / mock-user / 占位符
const SECRET_PATTERNS = [
  { name: 'appsecret', re: /(?:appsecret|app_secret)\s*[:=]\s*['"]?([A-Za-z0-9_\-]{20,})/i },
  { name: 'openid', re: /openid\s*[:=]\s*['"]?([A-Za-z0-9_\-]{24,})/i },
  { name: 'bearer', re: /Bearer\s+([A-Za-z0-9_\-.]{32,})/i },
];

function scanFile(file) {
  if (!fs.existsSync(file)) return [];
  const text = fs.readFileSync(file, 'utf8');
  const hits = [];
  for (const p of SECRET_PATTERNS) {
    const m = p.re.exec(text);
    if (m) hits.push({ file: path.relative(HARNESS, file), pattern: p.name, sample: m[1].slice(0, 8) + '***' });
  }
  return hits;
}

async function main() {
  try {
    // 1) 运行时凭据泄露扫描（报告 + seen.jsonl + 最近 fixture 诊断）
    const files = [];
    for (const name of fs.readdirSync(REPORTS)) if (name.endsWith('.json')) files.push(path.join(REPORTS, name));
    files.push(path.join(HARNESS, 'mock-live', 'seen.jsonl'));
    const fixtures = path.join(HARNESS, 'fixture');
    if (fs.existsSync(fixtures)) {
      for (const name of fs.readdirSync(fixtures).filter(n => /^(v040-chain|full-chain|ux-audit)-/.test(n)).slice(-4)) {
        const diag = path.join(fixtures, name, 'diagnostic.txt');
        if (fs.existsSync(diag)) files.push(diag);
      }
    }
    const leaks = files.flatMap(scanFile);
    report.cases.leaks = leaks;
    check(report, 'runtime_no_credential_leak', leaks.length === 0,
      `scanned=${files.length}, leaks=${leaks.length}${leaks.length ? ' ' + JSON.stringify(leaks.slice(0, 3)) : ''}`, log);

    // 2) 失败响应可诊断性：/v1 错误结构带 code/message，server.mjs 错误结构带 error.message
    const apiV1 = fs.readFileSync(path.join(DSH_ROOT, 'src', 'api-v1.js'), 'utf8');
    const server = fs.readFileSync(path.join(HARNESS, 'mock-live', 'server.mjs'), 'utf8');
    const diagnostic = /ok:\s*false,\s*error:\s*['"][a-z_]+['"]/.test(apiV1)
      && /message:\s*['"`]/.test(apiV1)
      && /error:\s*\{[^}]*message/.test(server);
    check(report, 'failure_response_diagnosable', diagnostic, 'api-v1 code/message + mock error.message', log);

    // 3) Electron Fuses / ASAR 完整性
    const asar = path.join(UNPCK, 'resources', 'app.asar');
    const exe = path.join(UNPCK, 'Roost Desktop.exe');
    const asarHash = fs.existsSync(asar) ? createHash('sha256').update(fs.readFileSync(asar)).digest('hex') : '';
    const baseline = fs.existsSync(BASE) ? JSON.parse(fs.readFileSync(BASE, 'utf8')) : null;
    if (!baseline) {
      fs.mkdirSync(path.dirname(BASE), { recursive: true });
      fs.writeFileSync(BASE, JSON.stringify({ asar: asarHash, exe: fs.existsSync(exe) }, null, 2), 'utf8');
    }
    check(report, 'asar_integrity', Boolean(asarHash) && (!baseline || baseline.asar === asarHash),
      `hash=${asarHash.slice(0, 12)}, baseline=${baseline?.asar?.slice(0, 12) || 'created'}`, log);
    check(report, 'electron_exe_present', fs.existsSync(exe), exe, log);

    // 4) 可观测性指标：无日志 catch {} 数量（仅记录，不作硬门禁）
    const srcDir = path.join(DSH_ROOT, 'src');
    let silentCatch = 0;
    for (const f of fs.readdirSync(srcDir).filter(n => n.endsWith('.js'))) {
      const s = fs.readFileSync(path.join(srcDir, f), 'utf8');
      silentCatch += (s.match(/catch\s*\{\s*\}/g) || []).length;
    }
    report.metrics.silentCatchBlocks = silentCatch;
    report.ok = report.findings.length === 0;
    flushReport(report, OUT);
    console.log(JSON.stringify({ ok: report.ok, findings: report.findings, metrics: report.metrics, report: OUT }, null, 2));
    process.exitCode = report.ok ? 0 : 1;
  } catch (e) {
    report.findings.push('exception: ' + e.message);
    flushReport(report, OUT);
    console.error('SECURITY ERROR:', e.stack || e.message);
    process.exitCode = 1;
  }
}
main().then(() => process.exit(process.exitCode || 0));
