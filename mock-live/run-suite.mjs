#!/usr/bin/env node
/**
 * 一键测试入口：直接测本地最新源码，不打包、不手动同步内核。
 *
 * 用法（在 roost-test-harness 任意目录下均可）：
 *   node mock-live/run-suite.mjs                     # 0.4 原生受管链路（直链被测 dsh-roost）
 *   node mock-live/run-suite.mjs --builtin           # 改测 0.4 打包版内置内核
 *   node mock-live/run-suite.mjs --desktop --matrix --ux --audit  # 全量分层门禁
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
import {
  V040_SRC, PLAYWRIGHT, NODE24, TSX_CLI, SCHEMA, BASELINE_FILE,
  readReport, diffAgainstBaseline,
} from './v040/common.mjs';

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

function runStep(name, script, extraEnv = {}, outRel = null, runner = null) {
  const reportPath = outRel ? path.join(HARNESS, 'reports', outRel) : null;
  const env = { ...process.env, ...extraEnv };
  if (reportPath) env.CHAIN_OUT = reportPath;
  log(`▶ ${name} 开始`);
  const t0 = Date.now();
  const [bin, prefix = []] = runner || [NODE, []];
  const r = spawnSync(bin, [...prefix, path.join(HERE, script)], {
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

const KERNEL_MODE = has('--builtin') ? 'builtin' : 'injected';
const KERNEL_ENV = { V040_INJECT_KERNEL: KERNEL_MODE === 'injected' ? '1' : '0' };

async function main() {
  const results = [];
  try {
    log('0) 准备被测 dsh-roost 源码（增量 build-ts + junction 链接，不打包）');
    const k = ensureKernelDsh();
    log(`   dsh-roost=${k.sourceDir} branch=${k.branch} head=${k.head} dirty=${k.dirtyCount} mode=${k.mode}`);
    await ensureMockLive();
    const fw = await ensureFrameworkMock();

    const extra = {
      FRAMEWORK_HOST_PORT: String(fw.hostPort),
      ...(KERNEL_MODE === 'injected' ? { V040_INJECT_KERNEL: '1' } : {}),
      ...(reviewArg === 'on' ? { CHAIN_REVIEW: 'on' } : {}),
    };
    results.push(runStep(`0.4 原生受管链路（${KERNEL_MODE === 'injected' ? '直链被测 dsh-roost' : '内置内核'}）`,
      'framework-host-chain-v040.mjs', extra, 'framework-host-chain-v040.json', [NODE24, [TSX_CLI]]));
    if (has('--desktop')) {
      results.push(runStep('0.4 桌面 GUI 全链路（协议15 + UI 9）', 'agent-dsh-full-test.mjs', {
        ROOST_DESKTOP: V040_SRC,
        ...(fs.existsSync(PLAYWRIGHT) ? { PLAYWRIGHT } : {}),
        FRAMEWORK_HOST_PORT: String(fw.hostPort),
      }, null));
    }
    if (has('--ux')) {
      results.push(runStep('体验 / 可访问性审计（axe + 状态矩阵 + 请求探测）', 'v040/ux-audit.mjs', {}, 'ux-audit.json'));
      results.push(runStep('视觉与 ARIA 快照回归', 'v040/visual-snapshot.mjs', {}, 'visual-snapshot.json'));
    }
    if (has('--audit')) {
      results.push(runStep('生命周期与性能预算（装卸循环 + 切换耗时 + 内存稳态）', 'v040/lifecycle-perf.mjs', {}, 'lifecycle-perf.json'));
      results.push(runStep('安全 / 隐私 / 可诊断性审计', 'v040/security-audit.mjs', {}, 'security-audit.json'));
    }
    if (has('--matrix')) {
      results.push(runStep('dsh 扩展矩阵（scope/路由/两两/卸载）', 'v040/ext-matrix.mjs', {}, 'ext-matrix.json'));
      results.push(runStep('常驻不变量（ACL/deny/试运行/id/secret）', 'v040/invariants.mjs', {}, 'invariants.json'));
      results.push(runStep('框架插件矩阵（32 项清单/契约/真实加载）', 'v040/plugin-matrix.mjs', {}, 'plugin-matrix.json'));
      results.push(runStep('字段级故障注入（5 类×2 协议×2 传输 + 触发验证）', 'v040/fault-injection.mjs', {}, 'fault-injection.json'));
      results.push(runStep('属性测试 + pass^3（360 组策略）', 'v040/property-test.mjs', {}, 'property-test.json'));
      results.push(runStep('黄金集 golden-v1 回归门禁', 'v040/golden-suite.mjs', {}, 'golden-v1.json'));
      results.push(runStep('三层可测性矩阵（提示词/实发工具/调用结果）',
        'v040/prompt-tool-result-matrix.mjs', KERNEL_ENV, 'prompt-tool-result-matrix.json', [NODE24, [TSX_CLI]]));
      results.push(runStep('扩展三层矩阵（扩展工具下发/权限/结果链/装卸 diff）',
        'v040/ext-tool-matrix.mjs', KERNEL_ENV, 'ext-tool-matrix.json', [NODE24, [TSX_CLI]]));
    }

    const merged = { steps: results.flatMap(r => (r.report ? readReport(r.report)?.steps || [] : [])) };
    const baselineDiff = diffAgainstBaseline(merged, readReport(BASELINE_FILE));
    const ok = results.every((r) => r.ok)
      && !baselineDiff.newFailures.length && !baselineDiff.removedSteps.length;
    const out = {
      schema: SCHEMA,
      mode: 'v040',
      kernelMode: KERNEL_MODE,
      ok, finishedAt: new Date().toISOString(),
      kernel: { sourceDir: k.sourceDir, head: k.head, branch: k.branch, dirtyCount: k.dirtyCount },
      baselineDiff,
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
