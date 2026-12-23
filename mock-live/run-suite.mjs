#!/usr/bin/env node
/**
 * 一键测试入口：直接测本地最新源码，不打包、不手动同步内核。
 *
 * 用法（在 roost-test-harness 任意目录下均可）：
 *   node mock-live/run-suite.mjs                     # 默认：框架宿主链路 关审核 + 开默认审核 各一轮
 *   node mock-live/run-suite.mjs --review=on         # 只跑默认审核开启的一轮
 *   node mock-live/run-suite.mjs --desktop           # 追加桌面全链路 agent-dsh-full-test.mjs（协议15 + UI 9）
 *   node mock-live/run-suite.mjs --ui                # 追加框架消息页 UI 测试 framework-ui-verify.mjs
 *   DSH_SOURCE_DIR=D:/path/dsh-roost node mock-live/run-suite.mjs   # 指定被测 dsh-roost 源码树
 *
 * 自动完成：
 *   1) 复用或在本地拉起 mock-live（18090/18100/18080），测试结束只回收本脚本拉起的进程树；
 *   2) ensureKernelDsh()：增量 build-ts + 把 fixture 的 node_modules/dsh-roost junction 到源码树；
 *   3) 复用或拉起框架 --mock 实例（15299，读 douluo/bot 当前分支，不切换其 git 分支）；
 *   4) 串行执行选定脚本并汇总 reports/suite-latest.json，失败以非零码退出。
 * 边界：不接真实 QQ 网关、不调用真实 AI、不改四仓源码、不切分支。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { HARNESS, NODE, ensureKernelDsh } from './fixture.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const has = (f) => args.includes(f);
const reviewArg = (args.find(a => a.startsWith('--review=')) || '').split('=')[1] || (has('--review-on') ? 'on' : 'both');
const FRAMEWORK_ROOT = path.resolve(process.env.FRAMEWORK_ROOT || path.join(HARNESS, '..', 'douluo', 'bot'));
const FRAMEWORK_URL = (process.env.FRAMEWORK_UI_URL || 'http://127.0.0.1:15299').replace(/\/+$/, '');
const MOCK_BASE = 'http://127.0.0.1:18090';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (m) => process.stderr.write(`[run-suite ${new Date().toISOString().slice(11, 19)}] ${m}\n`);
const ownedChildren = [];

function killTree(pid) {
  if (!pid) return;
  try { execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', timeout: 15000 }); } catch { /* 已退出 */ }
}
async function cleanupOwned() {
  for (const c of ownedChildren.splice(0).reverse()) {
    killTree(c.child?.pid);
  }
}
process.on('SIGINT', () => { cleanupOwned().finally(() => process.exit(130)); });

async function fetchJson(url, timeout = 2000) {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(timeout) });
    if (!r.ok) return null;
    return await r.json();
  } catch { return null; }
}

async function ensureMockLive() {
  const st = await fetchJson(`${MOCK_BASE}/api/state`, 2000);
  if (st?.ok) {
    if (st.llmspy && st.llmspy.online === false) throw new Error('mock-live 在线但 llmspy 离线');
    log('mock-live 复用已在线实例 :18090');
    return;
  }
  log('拉起 mock-live server.mjs ...');
  const child = spawn(process.execPath, [path.join(HERE, 'server.mjs')], {
    cwd: HERE, stdio: 'ignore', windowsHide: true,
  });
  ownedChildren.push({ name: 'mock-live', child });
  const deadline = Date.now() + 90000;
  while (Date.now() < deadline) {
    const s = await fetchJson(`${MOCK_BASE}/api/state`, 2000);
    if (s?.ok && s?.llmspy?.online) { log('mock-live 就绪（llmspy 在线）'); return; }
    if (child.exitCode !== null) throw new Error(`mock-live 提前退出 code=${child.exitCode}`);
    await sleep(1000);
  }
  throw new Error('mock-live 90s 内未就绪');
}

async function ensureFrameworkMock() {
  const st = await fetchJson(`${FRAMEWORK_URL}/api/status`, 2000);
  if (st) {
    if (st.mock !== true) throw new Error(`${FRAMEWORK_URL} 已被非 mock 实例占用（mock=${st.mock}），请先关闭`);
    log('框架 mock 实例复用已在线实例');
    return { hostPort: Number(st?.host?.port) || 6807 };
  }
  log(`拉起框架 mock 实例（${FRAMEWORK_ROOT}，端口 15299）...`);
  const child = spawn(NODE, ['src/main.js', '--mock', '--serve', '--no-open'], {
    cwd: FRAMEWORK_ROOT,
    env: { ...process.env, ROOST_WEBUI_PORT: '15299' },
    stdio: 'ignore', windowsHide: true,
  });
  ownedChildren.push({ name: 'framework-mock', child });
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline) {
    const s = await fetchJson(`${FRAMEWORK_URL}/api/status`, 2000);
    if (s?.mock === true) {
      log(`框架 mock 就绪 host.port=${s?.host?.port}`);
      return { hostPort: Number(s?.host?.port) || 6807 };
    }
    if (child.exitCode !== null) throw new Error(`框架 mock 提前退出 code=${child.exitCode}`);
    await sleep(1000);
  }
  throw new Error('框架 mock 60s 内未就绪');
}

function runStep(name, script, extraEnv = {}, outRel = null) {
  const reportPath = outRel ? path.join(HARNESS, 'reports', outRel) : null;
  const env = { ...process.env, ...extraEnv };
  if (reportPath) env.CHAIN_OUT = reportPath;
  log(`▶ ${name} 开始`);
  const t0 = Date.now();
  const r = spawnSync(NODE, [path.join(HERE, script)], {
    cwd: HERE, env, stdio: 'inherit', timeout: 20 * 60 * 1000,
  });
  const elapsedSec = ((Date.now() - t0) / 1000).toFixed(1);
  let summary = { exitCode: r.status, elapsedSec };
  if (reportPath && fs.existsSync(reportPath)) {
    const j = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
    summary.ok = Boolean(j.ok);
    summary.findings = j.findings || [];
    summary.report = reportPath;
  }
  if (script === 'agent-dsh-full-test.mjs') {
    const j = JSON.parse(fs.readFileSync(path.join(HARNESS, 'reports', 'dsh-full-chain.json'), 'utf8'));
    summary.ok = Boolean(j.ok);
    summary.findings = j.findings || [];
    summary.protocol = `${(j.protocolCases || []).filter(x => x.ok).length}/${(j.protocolCases || []).length}`;
    summary.ui = `${(j.uiCases || []).filter(x => x.ok).length}/${(j.uiCases || []).length}`;
    summary.report = path.join(HARNESS, 'reports', 'dsh-full-chain.json');
  }
  log(`${summary.ok ? '✔' : '✘'} ${name} 结束 ok=${summary.ok} 耗时=${elapsedSec}s findings=${JSON.stringify(summary.findings || [])}`);
  return { name, script, ...summary };
}

async function main() {
  const results = [];
  const runChainOff = reviewArg === 'off' || reviewArg === 'both';
  const runChainOn = reviewArg === 'on' || reviewArg === 'both';
  try {
    log('0) 准备被测 dsh-roost 源码（增量 build-ts + junction 链接，不打包）');
    const k = ensureKernelDsh();
    log(`   dsh-roost=${k.sourceDir} branch=${k.branch} head=${k.head} dirty=${k.dirtyCount} mode=${k.mode}`);
    await ensureMockLive();
    const fw = await ensureFrameworkMock();

    if (runChainOff) {
      results.push(runStep('框架宿主全链路（关审核基线）', 'framework-host-chain-test.mjs',
        { CHAIN_REVIEW: 'off', FRAMEWORK_HOST_PORT: String(fw.hostPort) }, 'suite-chain-review-off.json'));
    }
    if (runChainOn) {
      results.push(runStep('框架宿主全链路（默认审核开启）', 'framework-host-chain-test.mjs',
        { CHAIN_REVIEW: 'on', FRAMEWORK_HOST_PORT: String(fw.hostPort) }, 'suite-chain-review-on.json'));
    }
    if (has('--ui')) {
      results.push(runStep('框架消息页 UI（测试会话）', 'framework-ui-verify.mjs', {}, null));
    }
    if (has('--desktop')) {
      results.push(runStep('桌面全链路（协议矩阵 + Electron UI）', 'agent-dsh-full-test.mjs', {}, null));
    }

    const ok = results.every((r) => r.ok);
    const out = {
      ok, finishedAt: new Date().toISOString(),
      kernel: { sourceDir: k.sourceDir, head: k.head, branch: k.branch, dirtyCount: k.dirtyCount },
      results,
    };
    const outFile = path.join(HARNESS, 'reports', 'suite-latest.json');
    fs.writeFileSync(outFile, JSON.stringify(out, null, 2), 'utf8');
    console.log(JSON.stringify(out, null, 2));
    process.exitCode = ok ? 0 : 1;
  } catch (e) {
    console.error('RUN-SUITE ERROR:', e.stack || e.message);
    process.exitCode = 1;
  } finally {
    await cleanupOwned();
  }
}
main();
