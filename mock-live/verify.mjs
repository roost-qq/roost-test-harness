#!/usr/bin/env node
/** 端到端自检：用真实 Roost Desktop 配置向 mock-live 发一条消息，检查思考块/输出/后台抓包。 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HARNESS = path.resolve(__dirname, '..');
const ROOST_DESKTOP = path.join(HARNESS, '..', 'Roost-Desktop');
const require = createRequire(import.meta.url);
const { _electron } = require(path.join(ROOST_DESKTOP,
  'packaging/node_modules/.pnpm/playwright@1.61.1/node_modules/playwright'));
const DESKTOP_EXE = path.join(ROOST_DESKTOP,
  'upstream/deepseek-harness/apps/desktop/.desktop-build/targets/win-x64/unsigned-artifacts/win-unpacked/Roost Desktop.exe');
const CONSOLE = 'http://127.0.0.1:18090/api';
const BASE_URL = 'http://127.0.0.1:18080/@roost-mock-live/mock/v1';

const env = Object.fromEntries(Object.entries(process.env).filter(([k]) =>
  /^(?:PROCESSOR_.+|NUMBER_OF_PROCESSORS|ProgramData|(?:Common)?Program(?:Files(?:\(x86\))?|W6432)|SystemRoot|windir|SystemDrive|ComSpec|PATHEXT|OS)$/i.test(k)));
Object.assign(env, {
  PATH: [path.join(process.env.SystemRoot, 'System32'), process.env.SystemRoot].join(';'),
  LOCALAPPDATA: process.env.LOCALAPPDATA || 'C:\\Users\\q9079\\AppData\\Local',
  APPDATA: process.env.APPDATA || 'C:\\Users\\q9079\\AppData\\Roaming',
  USERPROFILE: process.env.USERPROFILE || 'C:\\Users\\q9079',
  HOME: process.env.USERPROFILE || 'C:\\Users\\q9079',
  DEEPSEEK_BASE_URL: BASE_URL,
  DEEPSEEK_API_KEY: 'local-test-key',
  ROOST_MOCK_API_KEY: 'local-test-key',
  ROOST_DESKTOP_MANAGED: '1',
});

const before = await fetch(`${CONSOLE}/seen?limit=1000`).then(r => r.json()).catch(() => ({ items: [] }));
const beforeIds = new Set((before.items || []).map(x => x.id));
const report = { ok: false, steps: [], findings: [] };
const desktop = await _electron.launch({
  executablePath: DESKTOP_EXE, cwd: path.dirname(DESKTOP_EXE), env, args: [],
  chromiumSandbox: true, timeout: 45000,
});
try {
  const deadline = Date.now() + 60000;
  let page;
  while (Date.now() < deadline) {
    page = desktop.windows().find(w => w.url().startsWith('dsh-app://app/'));
    if (page) break;
    await new Promise(r => setTimeout(r, 200));
  }
  if (!page) throw new Error('window timeout');
  report.steps.push('window_opened');
  const bootDeadline = Date.now() + 30000;
  let booted = false;
  while (Date.now() < bootDeadline) {
    booted = await page.evaluate(() => {
      const s = document.querySelector('[data-dsh-boot]');
      return !(s && getComputedStyle(s).display !== 'none') && (document.body?.innerText || '').includes('新会话');
    }).catch(() => false);
    if (booted) break;
    await new Promise(r => setTimeout(r, 250));
  }
  report.bootReady = booted;
  report.steps.push(booted ? 'web_boot_ready' : 'web_boot_timeout');
  if (booted) {
    const skip = page.getByRole('button', { name: '暂时跳过' });
    if (await skip.isVisible().catch(() => false)) { await skip.click().catch(() => {}); report.steps.push('wizard_skipped'); }
    const ws = page.getByText('默认工作区', { exact: true });
    if (await ws.isVisible().catch(() => false)) { await ws.click().catch(() => {}); report.steps.push('workspace_opened'); }
    const composer = page.locator('[data-composer-input="true"]');
    if (await composer.isVisible().catch(() => false)) {
      const tag = `roost-check-${Date.now()}`;
      await composer.click();
      await page.keyboard.insertText(`${tag} 你好，测试模拟 AI`);
      await page.keyboard.press('Enter');
      report.sentText = tag;
      report.steps.push('message_sent');
      const waitEnd = Date.now() + 30000;
      while (Date.now() < waitEnd) {
        const s = await fetch(`${CONSOLE}/seen?limit=1000`).then(r => r.json()).catch(() => ({ items: [] }));
        const fresh = (s.items || []).filter(x => !beforeIds.has(x.id));
        if (fresh.length && fresh.some(x => x.toolCount > 5)) {
          report.desktopRequest = fresh[0];
          break;
        }
        await new Promise(r => setTimeout(r, 400));
      }
      await new Promise(r => setTimeout(r, 2500));
      const expand = page.getByText(/已完成，用时|已思考|思考过程/).first();
      if (await expand.isVisible().catch(() => false)) {
        await expand.click().catch(() => {});
        await new Promise(r => setTimeout(r, 600));
        report.expanded = true;
      }
      report.pageText = (await page.evaluate(() => document.body?.innerText || '').catch(() => ''))
        .replace(/\s+/g, ' ').slice(-1800);
      const shot = path.join(__dirname, 'verify-last.png');
      await page.screenshot({ path: shot, fullPage: false }).catch(() => {});
      report.screenshot = shot;
    } else report.findings.push('composer_missing');
  } else report.findings.push('web_boot_timeout');
} finally {
  await desktop.close().catch(() => {});
}
report.ok = !!report.desktopRequest && !report.findings.length && report.pageText?.includes(report.sentText);
console.log(JSON.stringify(report, null, 2));
process.exitCode = report.ok ? 0 : 1;
