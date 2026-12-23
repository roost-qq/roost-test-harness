#!/usr/bin/env node
/**
 * 框架「消息页」测试会话 UI 端到端验证。
 * 前置：框架仓 `node src/main.js --mock --serve --no-open`（默认端口可用 ROOST_WEBUI_PORT/参数指定）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { chromium } = require('C:/Users/q9079/WorkBuddy AI/workbody.work/Roost-Desktop/packaging/node_modules/.pnpm/playwright@1.61.1/node_modules/playwright');

const BASE = process.env.FRAMEWORK_UI_URL || 'http://127.0.0.1:15299/';
const API = BASE.replace(/\/+$/, '');
const OUT = 'C:/Users/q9079/WorkBuddy AI/workbody.work/roost-test-harness/runs/framework-mock-session.png';
const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok: !!ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
};

const browser = await chromium.launch({
  headless: true,
  executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe',
});
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.locator('.tab-item[data-tab="chat"]').click();
  await page.waitForTimeout(1500);
  const mockNew = page.locator('#chatMockNew');
  check('mock_entry_visible', await mockNew.isVisible());

  await mockNew.click();
  await page.waitForTimeout(300);
  check('dialog_opened', await page.locator('#chatMockDlg').evaluate((d) => d.open));
  await page.selectOption('#chatMockKind', 'group');
  await page.fill('#chatMockName', 'UI全链路测试群');
  await page.fill('#chatMockId', 'ui-verify-group');
  await page.click('#chatMockCreate');
  await page.waitForTimeout(1200);
  const title = await page.locator('#chatTitle').textContent().catch(() => '');
  check('session_created_and_opened', String(title).includes('UI全链路测试群'), title);
  const badge = await page.locator('.chat-session.active .chat-session-pin').allTextContents();
  check('test_badge_shown', badge.includes('测试'), badge.join(','));

  // 面板默认形态是富文本输入框（chatMd），测试会话的注入同样走这里
  const beforeStats = await (await fetch(API + '/api/ledger/stats?fast=1')).json();
  const beforeRows = Number((beforeStats.byChat || []).find((x) => x.chatId === 'ui-verify-group')?.rows || 0);

  await page.locator('#chatMd').fill('/help');
  await page.click('#chatSend');
  await page.waitForTimeout(1600);
  const msgs1 = await page.locator('#chatMsgs').innerText();
  check('inbound_rendered', msgs1.includes('/help'), msgs1.slice(0, 120).replace(/\s+/g, ' '));
  check('reply_rendered', /# 菜单|\/ping|全局菜单/.test(msgs1), msgs1.slice(0, 240).replace(/\s+/g, ' '));

  // 再发一次：验证 mock 出站 id 唯一，第二条回复同样进账本与消息区
  await page.locator('#chatMd').fill('/ping');
  await page.click('#chatSend');
  await page.waitForTimeout(1600);
  const msgs2 = await page.locator('#chatMsgs').innerText();
  check('second_reply_rendered', msgs2.includes('/ping') && (msgs2.match(/全局菜单|# 菜单/g) || []).length >= 2,
    msgs2.slice(0, 240).replace(/\s+/g, ' '));
  const afterStats = await (await fetch(API + '/api/ledger/stats?fast=1')).json();
  const afterRows = Number((afterStats.byChat || []).find((x) => x.chatId === 'ui-verify-group')?.rows || 0);
  check('ledger_rows_grow', afterRows >= beforeRows + 4, `${beforeRows} -> ${afterRows}`);
  await page.screenshot({ path: OUT, fullPage: false });
  console.log('screenshot:', OUT);
} finally {
  await browser.close();
}
if (results.some((x) => !x.ok)) process.exitCode = 1;
