/**
 * 0.4 新底座测试套件公共工具：路径解析、统一报告 schema、基线 diff。
 * 所有 v040/*.mjs 共用，避免重复硬编码 0.4 导出目录与 tsx 运行器。
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const HARNESS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const MOCK_LIVE = path.join(HARNESS, 'mock-live');
export const REPORTS = path.join(HARNESS, 'reports');
export const BASELINE_FILE = process.env.HARNESS_BASELINE || path.join(REPORTS, 'baseline-v040.json');
export const V040_SRC = process.env.V040_SOURCE_DIR || 'D:/WorkBuddy/rd-main-test/v040/src';
export const UNPCK = path.join(V040_SRC, 'upstream/deepseek-harness/apps/desktop/.desktop-build/targets/win-x64/unsigned-artifacts/win-unpacked');
export const EXE = path.join(UNPCK, 'Roost Desktop.exe');
export const TOOLS = path.join(V040_SRC, '.tools');
export const NODE24 = path.join(TOOLS, 'node-v24.22.3-win-x64/node.exe');
export const TSX_CLI = path.join(V040_SRC, 'upstream/deepseek-harness/node_modules/.pnpm/tsx@4.23.13/node_modules/tsx/dist/cli.mjs');
export const FRAMEWORK_ROOT = path.resolve(process.env.FRAMEWORK_ROOT || path.join(HARNESS, '..', 'douluo', 'bot'));
export const PLUGINS_ROOT = path.resolve(process.env.PLUGINS_ROOT || path.join(HARNESS, '..', 'douluo', 'qq-bot-roost-plugins'));
export const DSH_ROOT = path.resolve(process.env.DSH_ROOT || path.join(HARNESS, '..', 'douluo', 'dsh-roost'));
export const PLAYWRIGHT = process.env.PLAYWRIGHT || path.join(HARNESS, '..', 'Roost-Desktop',
  'packaging/node_modules/.pnpm/playwright@1.61.1/node_modules/playwright');

export const SCHEMA = 'roost-harness/v1';

export const sleep = (ms) => new Promise(r => setTimeout(r, ms));
export const stage = (tag) => (m) => process.stderr.write(`[${tag} ${new Date().toISOString().slice(11, 19)}] ${m}\n`);

/** Electron close() 只关窗口，子进程树（gpu/utility/renderer/host-job）会残留；按主 PID 整树回收 */
export function killElectronTree(electron) {
  if (!electron) return;
  try {
    // electron.close() 后 process() 可能抛 Playwright 内部错误，需整体 try 包住
    const pid = electron.process?.()?.pid;
    if (pid) execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', timeout: 10000 });
  } catch {}
}

/** 统一报告骨架：保证所有套件输出都能进同一份基线 diff 与 CI 门禁 */
export function makeReport(suite, extra = {}) {
  return {
    schema: SCHEMA,
    suite,
    ok: false,
    startedAt: new Date().toISOString(),
    steps: [],
    findings: [],
    cases: {},
    metrics: {},
    ...extra,
  };
}

export function flushReport(report, outFile) {
  report.finishedAt = new Date().toISOString();
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, JSON.stringify(report, null, 2), 'utf8');
}

export function check(report, name, ok, detail, log = stage('v040')) {
  if (!ok) report.findings.push(name);
  report.steps.push(`${ok ? 'PASS' : 'FAIL'} ${name}`);
  log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
  return ok;
}

/** 归一化动态会话 id（如 chain-g1-174768 → chain-g1-<id>），避免每次运行的会话号造成基线误报 */
export const normalizeStep = (name) => String(name).replace(/-(chain-[a-z0-9]+|[\w-]+?)-\d{5,}(?=\s|$)/gi, '-$1-<id>');

export function stepStatus(report) {
  const out = {};
  for (const s of report.steps || []) {
    const m = /^(PASS|FAIL)\s+(.+)$/.exec(s);
    if (m) {
      const key = normalizeStep(m[2]);
      // FAIL 优先：同规范化键既有 PASS 又有 FAIL 时不能被 PASS 覆盖，避免掩盖回归
      if (out[key] !== 'FAIL') out[key] = m[1];
    }
  }
  return out;
}

/** 对比当前报告与基线，返回新增失败 / 修复 / 新步骤 / 消失步骤 */
export function diffAgainstBaseline(report, baseline) {
  if (!baseline) return { compared: false, newFailures: report.findings || [], fixed: [], addedSteps: [], removedSteps: [] };
  const now = stepStatus(report), base = stepStatus(baseline);
  return {
    compared: true,
    newFailures: Object.keys(now).filter(k => now[k] === 'FAIL' && base[k] !== 'FAIL'),
    fixed: Object.keys(base).filter(k => base[k] === 'FAIL' && now[k] === 'PASS'),
    addedSteps: Object.keys(now).filter(k => !(k in base)),
    removedSteps: Object.keys(base).filter(k => !(k in now)),
  };
}

export function readReport(file) {
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
}

/** 把既有 0.4 链路报告补齐 schema 字段并作为基线写盘 */
export function saveBaseline(reportFile, outFile = BASELINE_FILE) {
  const j = readReport(reportFile);
  if (!j || !j.ok) throw new Error(`无法用未通过报告作为基线: ${reportFile}`);
  const baseline = { ...j, schema: j.schema || SCHEMA, suite: j.suite || 'framework-host-chain-v040' };
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, JSON.stringify(baseline, null, 2), 'utf8');
  return baseline;
}
