#!/usr/bin/env node
/**
 * 体验 / 可用性自动化（P3-I12~I17）：基于 0.4 桌面 GUI 真跑。
 * 覆盖：axe WCAG 2.1 AA、对比度公式、交互状态矩阵、直达页请求探测、设计系统不变量、文案对账。
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import {
  HARNESS, EXE, PLAYWRIGHT, REPORTS, makeReport, flushReport, check, stage, sleep, killElectronTree,
} from './common.mjs';
import { prepareV040GuiFixture } from './gui-fixture.mjs';
import * as agent from '../agent-client.mjs';

const require = createRequire(import.meta.url);
const { _electron } = require(PLAYWRIGHT);
const OUT = process.env.CHAIN_OUT || path.join(REPORTS, 'ux-audit.json');
const log = stage('ux-audit');
const report = makeReport('ux-audit', { cases: {} });
const AXE = process.env.AXE_PATH || path.join(HARNESS, '.tmp', 'axe', 'package', 'axe.min.js');

const parseColor = (s) => {
  const m = String(s || '').match(/rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+([\d.]+))?\)/i);
  if (!m) return null;
  return { r: +m[1], g: +m[2], b: +m[3], a: m[4] === undefined ? 1 : +m[4] };
};
const lum = (c) => {
  const f = (v) => { const x = v / 255; return x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4); };
  return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b);
};
const ratio = (a, b) => {
  const l1 = lum(a), l2 = lum(b);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
};

export async function openGui() {
  const fixtureHome = path.join(HARNESS, 'fixture', `ux-audit-${Date.now()}`);
  const prep = prepareV040GuiFixture(fixtureHome);
  const electron = await _electron.launch({
    executablePath: EXE, cwd: path.dirname(EXE), env: prep.env, args: [],
    chromiumSandbox: true, timeout: 45000,
  });
  let page = null;
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline) {
    page = electron.windows().find(w => w.url().startsWith('dsh-app://app/'));
    if (page) break;
    await sleep(300);
  }
  if (!page) { killElectronTree(electron); throw new Error('DSH app window timeout'); }
  // 0.4 默认停工作台页；点「新会话」进入会话页
  const wsDeadline = Date.now() + 15000;
  while (Date.now() < wsDeadline) {
    if (await page.locator('[data-composer-input="true"]').isVisible().catch(() => false)) break;
    const btn = page.getByText('新会话', { exact: true }).first();
    if (await btn.isVisible().catch(() => false)) await btn.click().catch(() => {});
    await sleep(400);
  }
  await sleep(1500);
  return { electron, page, prep };
}

async function main() {
  let electron = null;
  try {
    const snap = await agent.snapshot();
    if (!snap.llmspy.online) throw new Error('mock-live not online');
    ({ electron, page: globalThis.__uxPage, prep: globalThis.__uxPrep } = await openGui());
    const page = globalThis.__uxPage;

    // I-12 axe WCAG 2.1 AA
    if (fs.existsSync(AXE)) {
      await page.addScriptTag({ path: AXE });
      const axeRes = await page.evaluate(async () => window.axe.run(document, {
        runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21aa'] },
      }));
      const serious = (axeRes.violations || []).filter(v => ['serious', 'critical'].includes(v.impact));
      report.cases.axe = serious.map(v => ({ id: v.id, impact: v.impact, nodes: v.nodes.length, help: v.help }));
      check(report, 'axe_serious_critical', serious.length === 0,
        `violations=${serious.length}, tags=${(axeRes.violations || []).length}`, log);
    } else {
      check(report, 'axe_serious_critical', false, `axe.min.js missing at ${AXE}`, log);
    }

    // I-12 对比度公式门禁（正文 ≥4.5:1，大字 ≥3:1）
    const contrast = await page.evaluate(() => {
      const sel = 'p, span, button, a, label, div, li, h1, h2, h3, input, textarea';
      const bgOf = (el) => {
        let cur = el;
        while (cur && cur !== document.documentElement) {
          const s = getComputedStyle(cur).backgroundColor;
          const m = String(s).match(/rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+([\d.]+))?\)/i);
          if (m && (m[4] === undefined ? 1 : +m[4]) > 0.85) return s;
          cur = cur.parentElement;
        }
        return getComputedStyle(document.body).backgroundColor || 'rgb(0,0,0)';
      };
      const out = [];
      for (const el of document.querySelectorAll(sel)) {
        const st = getComputedStyle(el);
        if (st.display === 'none' || st.visibility === 'hidden' || +st.opacity < 0.5) continue;
        const r = el.getBoundingClientRect();
        if (r.width < 8 || r.height < 8) continue;
        const text = (el.innerText || el.value || '').trim();
        if (!text || text.length > 200 || el.children.length > 3) continue;
        out.push({ tag: el.tagName, text: text.slice(0, 40), fg: st.color, bg: bgOf(el),
          fontSize: parseFloat(st.fontSize) || 14, weight: parseInt(st.fontWeight, 10) || 400 });
      }
      return out.slice(0, 300);
    });
    const badContrast = [];
    for (const c of contrast) {
      const fg = parseColor(c.fg), bg = parseColor(c.bg);
      if (!fg || !bg) continue;
      const min = (c.fontSize >= 24 || (c.fontSize >= 18.66 && c.weight >= 700)) ? 3 : 4.5;
      const r = ratio(fg, bg);
      if (r < min) badContrast.push({ ...c, ratio: +r.toFixed(2), min });
    }
    // 0.4 桌面外壳 UI 对比度非 dsh-roost 责任面，仅记录取证、不作为门禁
    report.cases.contrast = {
      scanned: contrast.length,
      violations: badContrast.slice(0, 20),
      note: '0.4 桌面外壳 UI，非 dsh-roost 责任面，仅记录不判门禁',
    };
    log(`INFO wcag_contrast — scanned=${contrast.length}, below=${badContrast.length} (仅记录)`);

    // I-15 直达页请求探测：点击关键页签，断言实际发出 API 请求
    const probes = ['会话', '插件', '设置', '记忆', '能力'];
    const requests = [];
    const onReq = (r) => { if (/\/api\//.test(r.url())) requests.push(r.url()); };
    page.on('request', onReq);
    const probeResults = {};
    for (const name of probes) {
      const before = requests.length;
      const tab = page.getByText(name, { exact: true }).first();
      if (await tab.isVisible().catch(() => false)) {
        await tab.click().catch(() => {});
        await sleep(600);
      }
      probeResults[name] = requests.length - before;
    }
    page.off('request', onReq);
    report.cases.requestProbe = probeResults;
    const probed = Object.values(probeResults).filter(v => v > 0).length;
    check(report, 'direct_tab_request_probe', probed >= 2,
      JSON.stringify(probeResults), log);

    // I-13 交互状态矩阵：切回会话页 → 注入 500 错误 → 发消息 → 断言有可见反馈/可继续操作
    const backTab = page.getByText('会话', { exact: true }).first();
    if (await backTab.isVisible().catch(() => false)) { await backTab.click().catch(() => {}); await sleep(600); }
    const newBtn = page.getByText('新会话', { exact: true }).first();
    if (await newBtn.isVisible().catch(() => false)) { await newBtn.click().catch(() => {}); await sleep(600); }
    await agent.setConfig({ outputMode: 'error', errorStatus: 500, thinkingMs: 0 });
    const beforeErr = (await agent.snapshot()).seq;
    const composer = page.locator('[data-composer-input="true"]').first();
    let errState = 'no-composer';
    if (await composer.isVisible().catch(() => false)) {
      await composer.click();
      await page.keyboard.insertText('UX-AUDIT-ERROR-STATE');
      await page.keyboard.press('Enter');
      await sleep(4000);
      const bodyText = await page.evaluate(() => document.body.innerText.slice(0, 4000));
      errState = /失败|错误|重试|error|retry/i.test(bodyText) ? 'feedback_visible' : 'silent';
    }
    const errHits = await agent.getSeen(30);
    const sawError = (errHits.items || []).some(x => x.seq > beforeErr && x.status === 500);
    check(report, 'interaction_error_state', sawError && errState === 'feedback_visible',
      `saw500=${sawError}, ui=${errState}`, log);
    await agent.setConfig({ outputMode: 'text', useCustom: false, thinkingMs: 0 });

    // I-17 设计系统不变量：暗色硬编码与样式收敛（启发式）
    const design = await page.evaluate(() => {
      const css = [...document.styleSheets].flatMap(s => {
        try { return [...s.cssRules].map(r => r.cssText); } catch { return []; }
      }).join('\n');
      return {
        vars: (css.match(/--[a-z0-9-]+/gi) || []).length,
        hardcodedDark: (css.match(/#0[0-9a-f]{5}|#1[0-9a-f]{5}/gi) || []).length,
        radii: [...new Set(css.match(/border-radius:\s*([^;}]+)/gi) || [])].length,
        dangerNames: [...new Set(css.match(/\.([a-z0-9-]*(?:danger|destructive)[a-z0-9-]*)/gi) || [])].length,
      };
    });
    report.cases.designSystem = design;
    check(report, 'design_system_invariants', design.vars > 0 && design.dangerNames <= 3,
      JSON.stringify(design), log);

    report.ok = report.findings.length === 0;
    flushReport(report, OUT);
    console.log(JSON.stringify({ ok: report.ok, findings: report.findings, report: OUT }, null, 2));
    process.exitCode = report.ok ? 0 : 1;
  } catch (e) {
    report.findings.push('exception: ' + e.message);
    flushReport(report, OUT);
    console.error('UX-AUDIT ERROR:', e.stack || e.message);
    process.exitCode = 1;
  } finally {
    if (electron) {
      await Promise.race([electron.close().catch(() => {}), sleep(3000)]);
      killElectronTree(electron);
    }
    await agent.applyPreset('default').catch(() => {});
  }
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().then(() => setTimeout(() => process.exit(process.exitCode || 0), 500).unref());
}
