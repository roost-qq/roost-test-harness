#!/usr/bin/env node
/**
 * 响应式与视觉回归（P3-I18）：多视口 × 双主题（若支持）ARIA 语义快照 + 截图基线。
 * 首次运行生成基线到 fixture/visual-baseline/（gitignore）；--update-baseline 刷新。
 * 基线受 OS/字体/容器影响，ARIA 快照为主门禁，像素哈希变化仅作提示。
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { HARNESS, REPORTS, makeReport, flushReport, check, stage, sleep, killElectronTree } from './common.mjs';
import { openGui } from './ux-audit.mjs';
import * as agent from '../agent-client.mjs';

const OUT = process.env.CHAIN_OUT || path.join(REPORTS, 'visual-snapshot.json');
const BASE = path.join(HARNESS, 'fixture', 'visual-baseline');
const UPDATE = process.argv.includes('--update-baseline');
const VIEWPORTS = [{ width: 1280, height: 800 }, { width: 960, height: 640 }];
const VIEWS = ['会话', '设置', '记忆'];
const log = stage('visual-snapshot');
const report = makeReport('visual-snapshot', { cases: {} });

const sha = (buf) => createHash('sha256').update(buf).digest('hex');
/** 归一化动态时间/计数/随机 id，避免 ARIA 语义快照因状态栏刷新误报 */
const normalizeAria = (s) => String(s || '')
  .replace(/\b\d{1,2}:\d{2}(?::\d{2})?\b/g, '<time>')
  .replace(/\b\d{3,}\b/g, '<n>')
  .replace(/\b[0-9a-f]{8,}\b/gi, '<id>')
  // 工作台树展开态与「新会话」入口会随上一轮会话状态瞬变，非语义回归
  .replace(/\s*\[(?:expanded|collapsed)\]/g, '')
  .replace(/^\s*- treeitem "新会话"\s*$/gm, '')
  .split('\n').map(x => x.trimEnd()).filter(Boolean).join('\n');

async function toggleTheme(page) {
  const btn = page.getByText(/外观|主题|亮色|暗色/i).first();
  if (!(await btn.isVisible().catch(() => false))) return false;
  await btn.click().catch(() => {});
  await sleep(500);
  return true;
}

async function main() {
  let electron = null;
  try {
    await agent.applyPreset('default').catch(() => {});
    const { electron: e, page } = await openGui();
    electron = e;
    fs.mkdirSync(BASE, { recursive: true });
    const themes = ['default'];
    if (await toggleTheme(page)) themes.push('toggled');
    report.cases.themes = themes;

    let ariaChanged = 0, ariaCompared = 0, created = 0;
    for (const theme of themes) {
      for (const vp of VIEWPORTS) {
        await page.setViewportSize(vp);
        await sleep(400);
        for (const view of VIEWS) {
          const tab = page.getByText(view, { exact: true }).first();
          if (await tab.isVisible().catch(() => false)) { await tab.click().catch(() => {}); await sleep(500); }
          const key = `${view}-${vp.width}x${vp.height}-${theme}`;
          const aria = normalizeAria(await page.locator('body').ariaSnapshot().catch(() => ''));
          const png = await page.screenshot({ animations: 'disabled' });
          const ariaFile = path.join(BASE, key + '.aria.txt');
          const pngFile = path.join(BASE, key + '.png');
          const prev = fs.existsSync(ariaFile) ? fs.readFileSync(ariaFile, 'utf8') : null;
          if (!prev || UPDATE) {
            fs.writeFileSync(ariaFile, aria, 'utf8');
            fs.writeFileSync(pngFile, png);
            created += 1;
          } else {
            ariaCompared += 1;
            if (prev !== aria) {
              ariaChanged += 1;
              const a = prev.split('\n'), b = aria.split('\n');
              const diffLines = [...a.filter(x => !b.includes(x)).map(x => '-' + x),
                ...b.filter(x => !a.includes(x)).map(x => '+' + x)].slice(0, 12);
              report.cases[key] = { ariaChanged: true, prevLen: prev.length, nowLen: aria.length, diffLines,
                pngHashChanged: sha(fs.readFileSync(pngFile)) !== sha(png) };
            }
          }
        }
      }
    }
    check(report, 'aria_snapshot_stable', ariaChanged === 0,
      `compared=${ariaCompared}, changed=${ariaChanged}, created=${created}, themes=${themes.join('/')}`, log);
    report.ok = report.findings.length === 0;
    flushReport(report, OUT);
    console.log(JSON.stringify({ ok: report.ok, findings: report.findings, cases: report.cases, report: OUT }, null, 2));
    process.exitCode = report.ok ? 0 : 1;
  } catch (e) {
    report.findings.push('exception: ' + e.message);
    flushReport(report, OUT);
    console.error('VISUAL ERROR:', e.stack || e.message);
    process.exitCode = 1;
  } finally {
    if (electron) {
      await Promise.race([electron.close().catch(() => {}), sleep(3000)]);
      killElectronTree(electron);
    }
  }
}
main().then(() => setTimeout(() => process.exit(process.exitCode || 0), 500).unref());
