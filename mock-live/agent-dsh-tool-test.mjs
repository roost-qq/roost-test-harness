#!/usr/bin/env node
/**
 * 用 agent 控制 API 对最新版开发版 dsh-roost（fixture/kernel-root）做真实工具闭环测试。
 * 关键修正：必须用桌面会话实际声明的工具做闭环，并校验回传的 tool_result 不含
 * `unknown tool`；不再把「模型发出 tool_use」等同于「工具执行成功」。
 * 46 个 dsh-roost 宿主工具只挂 QQ 来源 roost-private/roost-social 会话，本脚本会
 * 明确记录该覆盖边界，避免误报。
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import * as agent from './agent-client.mjs';
import {
  HARNESS, KERNEL_ROOT, DESKTOP_EXE, PLAYWRIGHT, NODE,
  prepareFixtureHome, assertMockModel,
} from './fixture.mjs';

const require = createRequire(import.meta.url);
const { _electron } = require(PLAYWRIGHT);

const SCENARIO_ID = 'dsh-dev-tool-test';
const TAG = `AGENT-TOOL-TEST-${Date.now()}`;
const fixtureHome = path.join(HARNESS, 'fixture', `agent-live-home-${Date.now()}`);
const report = { ok: false, tag: TAG, steps: [], findings: [], startedAt: new Date().toISOString() };
const outFile = path.join(HARNESS, 'reports', 'agent-dsh-tool-test.json');
const sleep = ms => new Promise(r => setTimeout(r, ms));

function flush() {
  report.finishedAt = new Date().toISOString();
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, JSON.stringify(report, null, 2), 'utf8');
}
function ensureKernel() {
  const info = JSON.parse(execFileSync(NODE, [path.join(HARNESS, 'harness.js'), 'sync'], { encoding: 'utf8' }));
  const pkg = JSON.parse(fs.readFileSync(path.join(KERNEL_ROOT, 'node_modules', 'dsh-roost', 'package.json'), 'utf8'));
  report.kernel = { root: KERNEL_ROOT, version: pkg.version, syncedFiles: info.synced, kernelFiles: info.kernelFiles };
}
const SAFE_TOOLS = ['list_agents', 'schedule_list', 'cordis_inspect', 'job_list', 'get_goal', 'glob'];
function pickTool(declared) {
  return SAFE_TOOLS.find(t => declared.includes(t)) || null;
}

let cleanupDone = false;
async function cleanup(desktop) {
  if (cleanupDone) return;
  cleanupDone = true;
  await desktop?.close().catch(() => {});
  await agent.activateScenario(null).catch(() => {});
  await agent.applyPreset('default').catch(() => {});
}
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    cleanup().finally(() => process.exit(130));
  });
}

async function main() {
  const s0 = await agent.snapshot();
  if (!s0.llmspy.online) throw new Error('mock-live / LLMSpy not online');
  ensureKernel();
  const { env, patchFile, baseURL } = prepareFixtureHome(fixtureHome);
  report.fixture = { home: fixtureHome, patchFile, providerBaseURL: baseURL };
  await agent.applyPreset('default');
  await agent.saveScenario({ id: SCENARIO_ID, name: 'dsh-roost 工具闭环（临时）', activate: false,
    ephemeral: true, ttlMs: 600000, rules: [] });
  report.steps.push('fixture_ready');
  flush();

  const desktop = await _electron.launch({
    executablePath: DESKTOP_EXE, cwd: path.dirname(DESKTOP_EXE), env, args: [],
    chromiumSandbox: true, timeout: 45000,
  });
  try {
    let page;
    const wDeadline = Date.now() + 60000;
    while (Date.now() < wDeadline) {
      page = desktop.windows().find(w => w.url().startsWith('dsh-app://app/'));
      if (page) break;
      await sleep(200);
    }
    if (!page) throw new Error('window timeout');
    report.steps.push('window_opened');

    let booted = false;
    const bDeadline = Date.now() + 30000;
    while (Date.now() < bDeadline) {
      booted = await page.evaluate(() => {
        const s = document.querySelector('[data-dsh-boot]');
        return !(s && getComputedStyle(s).display !== 'none') && (document.body?.innerText || '').includes('新会话');
      }).catch(() => false);
      if (booted) break;
      await sleep(250);
    }
    report.bootReady = booted;
    if (!booted) throw new Error('web boot timeout');
    report.steps.push('web_boot_ready');

    const skip = page.getByRole('button', { name: '暂时跳过' });
    if (await skip.isVisible().catch(() => false)) { await skip.click().catch(() => {}); report.steps.push('wizard_skipped'); }
    const ws = page.getByText('默认工作区', { exact: true });
    if (await ws.isVisible().catch(() => false)) { await ws.click().catch(() => {}); report.steps.push('workspace_opened'); }

    const composer = page.locator('[data-composer-input="true"]');
    if (!await composer.isVisible({ timeout: 8000 }).catch(() => false)) throw new Error('composer missing');

    // 1) 探针：拿当前会话真实声明的工具集合，并校验 patch 生效（模型名）
    const probeSince = (await agent.snapshot()).seq;
    await composer.click({ timeout: 5000 });
    await page.keyboard.insertText(`${TAG} 你好，请列出可用能力`);
    await page.keyboard.press('Enter');
    report.steps.push('probe_sent');
    const probe = await assertMockModel(probeSince, 'roost-test-model', 15000);
    const declared = (probe.full.body?.tools || []).map(t => t.name || t.function?.name).filter(Boolean).sort();
    report.sessionScope = {
      declaredToolCount: declared.length,
      declaredTools: declared,
      hasRoostHostTools: declared.includes('qq_mute'),
      note: '桌面默认会话挂载 DSH 内置工具；46 个 dsh-roost 宿主工具仅挂 QQ 来源 roost-private/roost-social 会话',
    };
    if (declared.length === 0) report.findings.push('no_declared_tools');
    flush();

    const chosenTool = pickTool(declared);
    if (!chosenTool) {
      report.findings.push('no_safe_tool_available');
      throw new Error('no safe declared tool to call');
    }
    report.chosenTool = chosenTool;

    // 2) 注册临时剧本：调用实际声明的只读工具，再用 afterTool 收敛
    await agent.saveScenario({
      id: SCENARIO_ID, name: 'dsh-roost 工具闭环（临时）', activate: true,
      ephemeral: true, ttlMs: 600000,
      rules: [
        { when: { match: `${TAG}-TOOL`, hasToolResult: false, afterTool: false },
          then: { outputMode: 'tool', thinkingMs: 150,
            thinkingText: `正在解析意图并调用 ${chosenTool}……`,
            toolSteps: [{ tool: chosenTool, arguments: {} }],
            chunkDelayMs: 5, stream: true } },
        { when: { afterTool: true },
          then: { outputMode: 'text', useCustom: true,
            customText: 'AGENT-TEST-CONVERGED：模拟工具调用已完成并收敛。',
            thinkingMs: 100, thinkingText: '工具结果已返回，正在汇总……',
            chunkDelayMs: 5, stream: true } },
      ],
    });
    report.steps.push('scenario_registered');

    const since = (await agent.snapshot()).seq;
    await composer.click({ timeout: 5000 });
    await page.keyboard.insertText(`${TAG}-TOOL 请调用 ${chosenTool}`);
    await page.keyboard.press('Enter');
    report.steps.push('message_sent');

    const toolHit = await agent.waitFor({ since, match: `${TAG}-TOOL`,
      tool: chosenTool, scenario: SCENARIO_ID, mainOnly: true, timeout: 15000 });
    report.toolRequest = toolHit.ok ? {
      seq: toolHit.full.seq, id: toolHit.full.id, status: toolHit.full.status,
      protocol: toolHit.full.protocol, requestModel: toolHit.full.body?.model,
      requestKind: toolHit.full.requestKind, toolCount: toolHit.item.toolCount,
      messageCount: toolHit.item.messageCount, systemLength: toolHit.item.systemLength,
      decision: toolHit.item.decision, resolution: toolHit.item.resolution,
    } : null;
    if (!toolHit.ok || !(toolHit.full.decision?.tools || []).includes(chosenTool)) {
      report.findings.push('tool_use_not_seen');
    } else report.steps.push('tool_use_seen');
    flush();

    // 3) 校验工具结果回传真实成功：不允许 unknown tool / Error
    let toolResultHit = null;
    let toolError = null;
    const scanDeadline = Date.now() + 12000;
    while (Date.now() < scanDeadline) {
      const list = await agent.getSeen(60);
      const main = (list.items || []).filter(x => (x.seq || 0) > since && x.requestKind === 'main');
      for (const it of main) {
        if (it.toolError) toolError = it.toolError;
        const full = await agent.getDetail(it.id);
        const msgs = full?.body?.messages || [];
        const hasResult = msgs.some(m =>
          m?.role === 'tool' || m?.tool_call_id ||
          (Array.isArray(m?.content) && m.content.some(b => b?.type === 'tool_result')));
        if (hasResult && !toolResultHit) toolResultHit = { seq: it.seq, id: it.id, roles: msgs.map(m => m.role) };
      }
      if (toolResultHit && toolError) break;
      await sleep(250);
    }
    report.toolResult = { ...(toolResultHit || {}), toolError };
    if (toolError) report.findings.push('tool_execution_failed: ' + String(toolError).slice(0, 120));
    if (!toolResultHit) report.findings.push('tool_result_not_seen');
    else report.steps.push('tool_result_verified');
    flush();

    const convHit = await agent.waitFor({ since, match: 'AGENT-TEST-CONVERGED',
      scenario: SCENARIO_ID, mainOnly: true, timeout: 12000 });
    report.convergence = convHit.ok ? {
      seq: convHit.full.seq, id: convHit.full.id, status: convHit.full.status,
      decision: convHit.item.decision, responseText: convHit.full.responseText || convHit.item.responseText || '',
      resolution: convHit.item.resolution,
    } : null;
    if (!convHit.ok || !String(convHit.full.responseText || '').includes('AGENT-TEST-CONVERGED')) {
      report.findings.push('convergence_not_seen');
    } else report.steps.push('convergence_seen');

    await sleep(700);
    const expand = page.getByText(/已完成，用时|已思考|思考过程/).first();
    if (await expand.isVisible().catch(() => false)) {
      await expand.click().catch(() => {});
      await sleep(300);
      report.expanded = true;
    }
    report.pageText = (await page.evaluate(() => document.body?.innerText || '').catch(() => ''))
      .replace(/\s+/g, ' ').slice(-1600);
    const shot = path.join(HARNESS, 'runs', 'agent-dsh-tool-test.png');
    fs.mkdirSync(path.dirname(shot), { recursive: true });
    await page.screenshot({ path: shot, fullPage: false }).catch(() => {});
    report.screenshot = shot;

    if (!report.pageText.includes('AGENT-TEST-CONVERGED') && !report.pageText.includes('模拟工具调用')) {
      report.findings.push('page_missing_final_text');
    }
    const spy = await agent.getLlmspy({ project: 'roost-mock-live', limit: 20, full: 1 });
    report.llmspyCount = Array.isArray(spy) ? spy.length : (spy?.items?.length || 0);
  } finally {
    await cleanup(desktop);
  }
  report.ok = !report.findings.length && !!report.toolRequest && !!report.convergence;
  flush();
  console.log(JSON.stringify(report, null, 2));
  process.exitCode = report.ok ? 0 : 1;
}

main().catch(e => {
  report.findings.push('exception: ' + e.message);
  flush();
  console.error(JSON.stringify(report, null, 2));
  process.exit(1);
});
