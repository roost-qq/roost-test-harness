#!/usr/bin/env node
/** L3 cross-layer driver: packaged Electron (Playwright 1.61.1) + local KERNEL_ROOT + mock provider + LLMSpy. */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { HARNESS_ROOT, ROOST_DESKTOP, LLMSPY_BASE } from './paths.js';
import { prepareRunConfig, startMock, stopMock, seenClear, seenEntries } from './mock.js';
import { loadScenario } from './scenario.js';

const require = createRequire(import.meta.url);
const { _electron } = require(path.join(ROOST_DESKTOP,
  'packaging/node_modules/.pnpm/playwright@1.61.1/node_modules/playwright'));

const argv = process.argv.slice(2);
const flag = (name, def) => {
  const eq = argv.find(a => a.startsWith(name + '='));
  if (eq !== undefined) return eq.slice(name.length + 1);
  const i = argv.indexOf(name);
  return i >= 0 ? (argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : true) : def;
};
const scenarioId = flag('--scenario', 'smoke-tool-call');
const fixtureHome = flag('--fixture-home', path.join(HARNESS_ROOT, 'fixture', `dsh-home-${Date.now()}`));
const reportFile = flag('--report', path.join(HARNESS_ROOT, 'reports', 'l3-report.json'));
const timeoutMs = Number(flag('--timeout', 90000));
const DESKTOP_EXE = path.join(ROOST_DESKTOP,
  'upstream/deepseek-harness/apps/desktop/.desktop-build/targets/win-x64/unsigned-artifacts/win-unpacked/Roost Desktop.exe');
const KERNEL_ROOT = path.join(HARNESS_ROOT, 'fixture', 'kernel-root');

const profile = path.join(fixtureHome, 'profile');
const data = path.join(fixtureHome, 'data');
const roost = path.join(fixtureHome, 'roost');
const roostData = path.join(fixtureHome, 'roost-data');
const workspace = path.join(fixtureHome, 'workspace');
// fixtureHome is fresh per run (allocated by harness.js): prior tool_result entries
// in session history would make has_tool_result() true on turn 1 and suppress tool_use.
for (const d of [profile, data, roost, roostData, workspace,
  path.join(profile, 'temp'), path.join(profile, 'roaming'), path.join(profile, 'local'),
  path.join(fixtureHome, 'cache'), path.join(fixtureHome, 'profiles', 'desktop')]) {
  fs.mkdirSync(d, { recursive: true });
}
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) =>
  /^(?:PROCESSOR_.+|NUMBER_OF_PROCESSORS|ProgramData|(?:Common)?Program(?:Files(?:\(x86\))?|W6432)|SystemRoot|windir|SystemDrive|ComSpec|PATHEXT|OS)$/i.test(k)));
Object.assign(env, {
  PATH: [path.join(process.env.SystemRoot, 'System32'), process.env.SystemRoot].join(';'),
  TEMP: path.join(profile, 'temp'), TMP: path.join(profile, 'temp'),
  DSH_HOME: fixtureHome, HOME: profile, USERPROFILE: profile,
  XDG_CACHE_HOME: fixtureHome, XDG_CONFIG_HOME: fixtureHome, XDG_STATE_HOME: fixtureHome,
  APPDATA: path.join(profile, 'roaming'), LOCALAPPDATA: path.join(profile, 'local'),
  NARB_NATIVE_CACHE_DIR: path.join(fixtureHome, 'cache'),
  ROOST_HOME: roost, DSH_ROOST_DATA: roostData,
  ROOST_DESKTOP_WORKSPACE_ROOT: workspace,
  ROOST_DESKTOP_DATA_ROOT: data,
  DSH_DESKTOP_DIAGNOSTIC_FILE: path.join(profile, 'diagnostic.txt'),
  ROOST_DESKTOP_MANAGED: '1',
  ROOST_DESKTOP_KERNEL_ROOT: KERNEL_ROOT,
  DEEPSEEK_BASE_URL: `${LLMSPY_BASE}/@roost-test-${scenarioId}/mock`,
  DEEPSEEK_API_KEY: 'local-test-key',
  ROOST_MOCK_API_KEY: 'local-test-key',
});

const errors = [];
const consoleMessages = [];
const report = {
  schemaVersion: 1, suite: 'l3', scenario: scenarioId,
  executable: DESKTOP_EXE, kernelRoot: KERNEL_ROOT,
  providerBaseURL: env.DEEPSEEK_BASE_URL,
  findings: [], steps: [],
};

let baselineIds = new Set();
try {
  const r = await fetch(`${LLMSPY_BASE}/api/requests?project=roost-test-${scenarioId}&limit=200`);
  baselineIds = new Set((await r.json()).map(item => item.id));
} catch {}

const runDir = path.join(HARNESS_ROOT, 'runs', `l3-${Date.now()}`);
fs.mkdirSync(runDir, { recursive: true });
report.runDir = runDir;
report.mockConfig = prepareRunConfig(runDir, loadScenario(scenarioId));
await startMock(report.mockConfig);
await seenClear().catch(() => {});

const desktop = await _electron.launch({
  executablePath: DESKTOP_EXE,
  cwd: path.dirname(DESKTOP_EXE),
  env,
  args: [],
  chromiumSandbox: true,
  timeout: 45000,
});
try {
  const deadline = Date.now() + timeoutMs;
  let page;
  while (Date.now() < deadline) {
    page = desktop.windows().find(w => w.url().startsWith('dsh-app://app/'));
    if (page) break;
    await new Promise(r => setTimeout(r, 200));
  }
  if (!page) {
    report.findings.push({ level: 'P0', type: 'window_timeout', expected: 'dsh-app://app/**',
      actual: desktop.windows().map(w => w.url()) });
  } else {
    page.setDefaultTimeout(35000);
    page.on('pageerror', exc => errors.push(String(exc)));
    page.on('console', msg => {
      if (['error', 'warning'].includes(msg.type())) consoleMessages.push(`[${msg.type()}] ${msg.text()}`);
    });
    report.steps.push('window_opened');
    report.product = await page.evaluate(() => window.dshDesktop?.productMetadata?.() || null).catch(e => String(e));
    report.steps.push('product_metadata_read');
    const bootDeadline = Date.now() + Math.min(timeoutMs, 25000);
    let booted = false;
    while (Date.now() < bootDeadline) {
      booted = await page.evaluate(() => {
        const splash = document.querySelector('[data-dsh-boot]');
        const splashVisible = splash && getComputedStyle(splash).display !== 'none';
        return !splashVisible && (document.body?.innerText || '').includes('新会话');
      }).catch(() => false);
      if (booted) break;
      await new Promise(r => setTimeout(r, 250));
    }
    report.bootReady = booted;
    report.navigationBridge = await page.evaluate(() =>
      typeof window.__ROOST_PRODUCT_NAVIGATION_BRIDGE__?.requestRoute === 'function').catch(() => false);
    report.steps.push(booted ? 'web_boot_ready' : 'web_boot_timeout');
    if (!booted) {
      report.bootText = await page.evaluate(() => document.body?.innerText?.slice(0, 400)).catch(() => '');
      report.findings.push({ level: 'P0', type: 'web_boot_timeout', expected: 'main shell rendered',
        actual: report.bootText, console: consoleMessages.slice(-6) });
    } else {
      const skip = page.getByRole('button', { name: '暂时跳过' });
      if (await skip.isVisible().catch(() => false)) {
        await skip.click().catch(() => {});
        report.steps.push('wizard_skipped');
        await new Promise(r => setTimeout(r, 800));
      }
      const workspace = page.getByText('默认工作区', { exact: true });
      if (await workspace.isVisible().catch(() => false)) {
        await workspace.click().catch(() => {});
        report.steps.push('workspace_opened');
        await new Promise(r => setTimeout(r, 1000));
      }
      const composer = page.locator('[data-composer-input="true"]');
      if (await composer.isVisible().catch(() => false)) {
        const runId = `roost-run-${Date.now()}`;
        report.runId = runId;
        const text = `${runId} 禁言群友 10 分钟`;
        await composer.click();
        await page.keyboard.insertText(text);
        await page.keyboard.press('Enter');
        report.steps.push('message_sent');
        report.sentText = text;
        const waitDeadline = Date.now() + Math.min(timeoutMs, 30000);
        let fresh = [];
        while (Date.now() < waitDeadline) {
          try {
            const res = await fetch(`${LLMSPY_BASE}/api/requests?project=roost-test-${scenarioId}&limit=200&full=1`);
            fresh = (await res.json()).filter(item => !baselineIds.has(item.id));
          } catch {}
          if (fresh.length > 0 && (await seenEntries().catch(() => [])).length > 0) break;
          await new Promise(r => setTimeout(r, 400));
        }
        report.steps.push(fresh.length ? 'llmspy_request_seen' : 'llmspy_request_timeout');
        report.llmspyFreshIds = fresh.map(item => item.id);
        await new Promise(r => setTimeout(r, 1200));
        await page.screenshot({ path: reportFile + '.png', fullPage: false }).catch(() => {});
        report.screenshot = reportFile + '.png';
        report.pageTextAfter = (await page.evaluate(() => document.body?.innerText || '').catch(() => ''))
          .replace(/\s+/g, ' ').slice(0, 1200);
        report.steps.push('page_updated_captured');
      } else {
        report.findings.push({ level: 'P0', type: 'composer_missing', expected: '[data-composer-input="true"]',
          actual: 'not visible after workspace open' });
      }
    }
    fs.mkdirSync(path.dirname(reportFile), { recursive: true });
    if (!report.screenshot) {
      await page.screenshot({ path: reportFile + '.png', fullPage: false }).catch(() => {});
      report.screenshot = reportFile + '.png';
    }
  }
} finally {
  await desktop.close().catch(() => {});
  report.vidaimockSeen = (await seenEntries().catch(() => []))
    .map(item => ({ kind: item.kind, path: item.path || item.message?.path, status: item.status }));
  await stopMock().catch(() => {});
}
if (errors.length) {
  report.findings.push({ level: 'P0', type: 'pageerror', expected: 'no fatal JS errors', actual: errors.slice(0, 3).join(' | ') });
}
let freshRecords = [];
try {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(`${LLMSPY_BASE}/api/requests?project=roost-test-${scenarioId}&limit=200&full=1`);
      freshRecords = (await res.json()).filter(item => !baselineIds.has(item.id));
      break;
    } catch (err) {
      if (attempt === 2) throw err;
      await new Promise(r => setTimeout(r, 300));
    }
  }
  report.llmspyRequests = freshRecords.length;
  report.llmspyToolCalls = freshRecords.flatMap(item =>
    (item.llm?.output?.parts || [])
      .filter(part => part.type === 'tool_call' || part.toolCall)
      .map(part => ({
        tool: part.toolCall?.name || part.name,
        arguments: part.toolCall?.arguments || part.arguments || part.input,
        recordId: item.id,
      })));
} catch (e) {
  report.llmspyRequests = 0;
  report.llmspyToolCalls = [];
  report.findings.push({ level: 'P1', type: 'llmspy_query_failed', expected: 'reachable and parseable', actual: e.message });
}
const scenario = loadScenario(scenarioId);
for (const exp of scenario.expect || []) {
  if (exp.type === 'tool_call') {
    const hit = report.llmspyToolCalls.find(call =>
      call.tool === exp.tool && Object.entries(exp.arguments || {})
        .every(([k, v]) => {
          const actual = typeof call.arguments === 'string' ? (() => { try { return JSON.parse(call.arguments); } catch { return {}; } })() : call.arguments;
          return String(actual?.[k]) === String(v);
        }));
    if (!hit) report.findings.push({ level: exp.level || 'P0', type: 'tool_call',
      expected: { tool: exp.tool, arguments: exp.arguments }, actual: report.llmspyToolCalls.slice(0, 3) });
  } else if (exp.type === 'status') {
    const bad = freshRecords.filter(item => Number(item.response?.status) !== Number(exp.status));
    if (bad.length) report.findings.push({ level: exp.level || 'P1', type: 'status',
      expected: exp.status, actual: bad.map(item => item.response?.status) });
  } else if (exp.type === 'no_error') {
    const bad = freshRecords.filter(item => Number(item.response?.status) >= 400);
    if (bad.length) report.findings.push({ level: exp.level || 'P0', type: 'no_error',
      expected: 'all < 400', actual: bad.map(item => item.response?.status) });
  }
}
if (report.runId && report.pageTextAfter) {
  if (!report.pageTextAfter.includes(report.runId) || report.pageTextAfter.includes('处理失败')) {
    report.findings.push({ level: 'P0', type: 'page_update', expected: `${report.runId} rendered without failure`,
      actual: report.pageTextAfter.slice(-300) });
  }
}
report.steps.push('assertions_checked');
if (consoleMessages.length) report.consoleMessages = consoleMessages.slice(-12);
report.exitCode = report.findings.some(f => f.level === 'P0') ? 1 : report.findings.length ? 2 : 0;
report.ok = report.exitCode === 0;
fs.mkdirSync(path.dirname(reportFile), { recursive: true });
fs.writeFileSync(reportFile, JSON.stringify(report, null, 2), 'utf8');
console.log(JSON.stringify(report, null, 2));
process.exitCode = report.exitCode;
