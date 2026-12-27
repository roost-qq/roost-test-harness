#!/usr/bin/env node
/** 共享的桌面端 fixture 构造与 patch 口径，避免各测试脚本再次分叉。 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as agent from './agent-client.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const HARNESS = path.resolve(__dirname, '..');
// ROOST_DESKTOP 可指向独立导出的干净桌面源码/构建目录，默认沿用工作区 Roost-Desktop。
// 单独覆盖 DESKTOP_EXE / PLAYWRIGHT 亦可，方便切换基座而不动本地脏树。
export const ROOST_DESKTOP = path.resolve(process.env.ROOST_DESKTOP || path.join(HARNESS, '..', 'Roost-Desktop'));
export const KERNEL_ROOT = path.join(HARNESS, 'fixture', 'kernel-root');
export const DESKTOP_EXE = process.env.DESKTOP_EXE
  ? path.resolve(process.env.DESKTOP_EXE)
  : path.join(ROOST_DESKTOP,
    'upstream/deepseek-harness/apps/desktop/.desktop-build/targets/win-x64/unsigned-artifacts/win-unpacked/Roost Desktop.exe');
export const PLAYWRIGHT = process.env.PLAYWRIGHT
  ? path.resolve(process.env.PLAYWRIGHT)
  : path.join(ROOST_DESKTOP,
    'packaging/node_modules/.pnpm/playwright@1.61.1/node_modules/playwright');
export const NODE = 'C:/Program Files/nodejs/node.exe';
export const DEFAULT_DSH_SOURCE = path.join(HARNESS, '..', 'douluo', 'dsh-roost');

/**
 * 直接测本地 dsh-roost 源码树（默认 douluo/dsh-roost，可用 DSH_SOURCE_DIR 覆盖），无需打包：
 *   1) 跑 scripts/build-ts.mjs 保证 src/ 与 client/ 产物与 ts-src 同步（可重现，不弄脏树）；
 *   2) 把 fixture/kernel-root/node_modules/dsh-roost 刷新为该源码树的【真实目录副本】。
 *      必须用真实目录而非 junction：桌面 managedRoostPackage() 用 lstatSync 校验并拒绝符号链接；
 *      桌面加载入口由 host-kernel-preload.cjs 在 Host 子进程注入 ROOST_DESKTOP_KERNEL_ROOT 指定到 KERNEL_ROOT。
 * 安全约束：删旧目标前严格校验路径位于 KERNEL_ROOT 下；若旧目标是 symlink 先 rmdir 只删链接，绝不递归删目标。
 * 设 DSH_KERNEL_PRESTAGED=1 可跳过本函数（沿用调用方预先放好的内核）。
 */
export function ensureKernelDsh(opts = {}) {
  const kernelPkg = path.join(KERNEL_ROOT, 'node_modules', 'dsh-roost');
  if (process.env.DSH_KERNEL_PRESTAGED === '1' && !opts.force) {
    process.env.DSH_ROOST_DIR = kernelPkg;
    process.env.SKIP_KERNEL_SYNC = '1';
    return { mode: 'prestaged', kernelPkg };
  }
  const srcDir = path.resolve(opts.sourceDir || process.env.DSH_SOURCE_DIR || DEFAULT_DSH_SOURCE);
  for (const f of ['package.json', 'scripts/build-ts.mjs', 'cordis.patch.yml']) {
    if (!fs.existsSync(path.join(srcDir, f))) throw new Error(`DSH source invalid (${srcDir}): missing ${f}`);
  }
  const git = (args) => execFileSync('git', ['-C', srcDir, ...args], { encoding: 'utf8' }).trim();
  const head = git(['rev-parse', '--short', 'HEAD']);
  const branch = git(['branch', '--show-current']);
  const dirtyCount = git(['status', '--short']).split('\n').filter(Boolean).length;

  if (opts.build !== false && process.env.DSH_SKIP_BUILD !== '1') {
    execFileSync(process.execPath, [path.join(srcDir, 'scripts', 'build-ts.mjs')], {
      cwd: srcDir, stdio: 'pipe', timeout: 180000,
    });
  }
  for (const f of ['src/host.js', 'client/client.js', 'cordis.patch.yml']) {
    if (!fs.existsSync(path.join(srcDir, f))) throw new Error(`DSH build output missing: ${f}`);
  }

  fs.mkdirSync(path.join(KERNEL_ROOT, 'node_modules'), { recursive: true });
  fs.writeFileSync(path.join(KERNEL_ROOT, 'package.json'),
    JSON.stringify({ name: 'roost-test-kernel-root', private: true }, null, 2) + '\n', 'utf8');

  if (!path.resolve(kernelPkg).startsWith(path.resolve(KERNEL_ROOT) + path.sep)) {
    throw new Error('refuse to touch kernelPkg outside KERNEL_ROOT');
  }
  const staging = path.join(KERNEL_ROOT, 'node_modules', `.dsh-staging-${Date.now()}`);
  fs.cpSync(srcDir, staging, {
    recursive: true,
    filter: (src) => {
      const name = path.basename(src);
      return !['.git', 'node_modules', '.tmp', '.cache'].includes(name) && !name.startsWith('_tmp_');
    },
  });
  if (fs.existsSync(kernelPkg) || fs.lstatSync(path.dirname(kernelPkg)).isDirectory()) {
    try {
      const st = fs.lstatSync(kernelPkg);
      if (st.isSymbolicLink()) {
        execFileSync('cmd', ['/c', 'rmdir', kernelPkg], { stdio: 'pipe' });
      } else {
        fs.rmSync(kernelPkg, { recursive: true, force: true });
      }
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
  }
  fs.renameSync(staging, kernelPkg);

  for (const f of ['package.json', 'cordis.patch.yml', 'src/host.js', 'client/client.js']) {
    const st = fs.lstatSync(path.join(kernelPkg, f));
    if (!st.isFile()) throw new Error(`kernel file not regular: ${f}`);
  }
  for (const d of [kernelPkg, path.join(kernelPkg, 'src'), path.join(kernelPkg, 'client')]) {
    if (!fs.lstatSync(d).isDirectory()) throw new Error(`kernel dir not real dir: ${d}`);
  }

  process.env.DSH_ROOST_DIR = kernelPkg;
  process.env.SKIP_KERNEL_SYNC = '1';
  return { mode: 'copy', sourceDir: srcDir, head, branch, dirtyCount, kernelPkg,
    built: opts.build !== false && process.env.DSH_SKIP_BUILD !== '1' };
}

// DSH 实际加载的 profile patch 路径（不是 <DSH_HOME>/profiles/desktop/...）
export const PATCH_REL = ['data', 'dsh-home', 'profiles', 'desktop', 'cordis.patch.yml'];
export const patchPath = fixtureHome => path.join(fixtureHome, ...PATCH_REL);

export function writeTestPatch(fixtureHome, baseURL = agent.PROVIDER_BASE_URL) {
  const patchFile = patchPath(fixtureHome);
  fs.mkdirSync(path.dirname(patchFile), { recursive: true });
  fs.writeFileSync(patchFile, [
    '- id: llm-deepseek', '  disabled: true',
    '- id: llm-deepseek-account', '  disabled: true',
    '- id: agent-default-model', '  config:',
    '    provider: roost-mock', '    model: roost-test-model',
    '- name: "@deepseek-ai/dsh-agent-default-model"', '  config:',
    '    provider: roost-mock', '    model: roost-test-model',
    '- id: llm-pi-ai', '  config:', '    providers:', '      roost-mock:',
    '        displayName: "Roost Mock Local (非官方本地模拟)"',
    '        apiKey: local-test-key', '        headers:',
    '          Authorization: "Bearer local-test-key"',
    '        api: openai-completions', `        baseURL: ${baseURL}`,
    '        models:', '          - id: roost-test-model',
    '            name: "Roost Mock Test Model (本地模拟·非官方)"',
    '            contextWindow: 128000', '            maxTokens: 8192',
    // QQ 宿主会话默认请求 reasoningEffort=low；不声明就被 pi-ai 拦成 UNSUPPORTED_REASONING_EFFORT
    '            reasoningEfforts:',
    '              low: "low"', '              high: "high"', '',
  ].join('\n'), 'utf8');
  return { patchFile, baseURL };
}

/**
 * 让打包版 DSH 的 profile 直接加载 KERNEL_ROOT 下的被测 dsh-roost 副本（不碰 app.asar、不改桌面源码）。
 * 原理（官方 app-boot 公开解析规则）：
 *  - 桌面 bootstrap 会清理外部 ROOST_DESKTOP_KERNEL_ROOT，因此 managedRoostPackage 通常不生效；
 *  - profile 的 package.json 已存在时 initProfile 不会覆写（桌面 applyRelease 保留之）；
 *  - bundles 用自定义名 roost-kernel-under-test 时，resolveBundleDir 在 installAnchor（asar）找不到，
 *    回落到 profileDir 的 node_modules 找到本地副本，bundle patch 与 layer.packageDir 均指向该副本；
 *  - 同时 dependencies 声明 dsh-roost 并在 profile/node_modules/dsh-roost 放副本，使 patch 中
 *    `name: dsh-roost` 的 bare 导入与 client 入口也解析到同一新副本（localPackageNames 优先）。
 */
function stageProfileLocalKernel(fixtureHome) {
  const srcKernel = path.join(KERNEL_ROOT, 'node_modules', 'dsh-roost');
  const profileDir = path.join(fixtureHome, 'data', 'dsh-home', 'profiles', 'desktop');
  const nmDir = path.join(profileDir, 'node_modules');
  fs.mkdirSync(nmDir, { recursive: true });
  const version = JSON.parse(fs.readFileSync(path.join(srcKernel, 'package.json'), 'utf8')).version || '0.0.0';
  for (const name of ['dsh-roost', 'roost-kernel-under-test']) {
    const dst = path.join(nmDir, name);
    fs.cpSync(srcKernel, dst, {
      recursive: true,
      filter: (src) => {
        const n = path.basename(src);
        return !['.git', 'node_modules', 'test', 'docs', 'ts-src', 'client-src'].includes(n);
      },
    });
  }
  const pkg = {
    name: 'dsh-profile-desktop', private: true,
    dependencies: { 'dsh-roost': version, 'roost-kernel-under-test': version },
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'roost-kernel-under-test'] } },
  };
  fs.writeFileSync(path.join(profileDir, 'package.json'), JSON.stringify(pkg, null, 2) + '\n', 'utf8');
}

export function prepareFixtureHome(fixtureHome, { withKernel = true } = {}) {
  const profile = path.join(fixtureHome, 'profile');
  const data = path.join(fixtureHome, 'data');
  const roost = path.join(fixtureHome, 'roost');
  const roostData = path.join(fixtureHome, 'roost-data');
  const workspace = path.join(fixtureHome, 'workspace');
  for (const d of [profile, data, roost, roostData, workspace,
    path.join(profile, 'temp'), path.join(profile, 'roaming'), path.join(profile, 'local'),
    path.join(fixtureHome, 'cache'), path.join(fixtureHome, 'profiles', 'desktop'),
    path.dirname(patchPath(fixtureHome))]) {
    fs.mkdirSync(d, { recursive: true });
  }
  const { patchFile, baseURL } = writeTestPatch(fixtureHome);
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
    ROOST_DESKTOP_WORKSPACE_ROOT: workspace, ROOST_DESKTOP_DATA_ROOT: data,
    DSH_DESKTOP_DIAGNOSTIC_FILE: path.join(profile, 'diagnostic.txt'),
    ROOST_DESKTOP_MANAGED: '1',
    DEEPSEEK_BASE_URL: baseURL, DEEPSEEK_API_KEY: 'local-test-key', ROOST_MOCK_API_KEY: 'local-test-key',
  });
  if (withKernel) {
    env.ROOST_DESKTOP_KERNEL_ROOT = KERNEL_ROOT;
    stageProfileLocalKernel(fixtureHome);
  }
  return { env, patchFile, baseURL, fixtureHome, workspace };
}

/** 断言首条主对话请求确实使用了测试模型（防 patch 路径写错导致 deepseek-flash 冒充） */
export async function assertMockModel(since, expected = 'roost-test-model', timeout = 10000) {
  const hit = await agent.waitFor({ since, mainOnly: true, timeout });
  if (!hit.ok) {
    const recent = (await agent.getSeen(5)).items || [];
    const diag = recent.map(x => `#${x.seq}:${x.requestKind}:${x.protocol}:${x.status}:${x.model}`).join(' ');
    throw new Error(`no main-chat request within ${timeout}ms (since=${since}, recent=${diag})`);
  }
  if (hit.full.body?.model !== expected) {
    throw new Error(`patch not effective: requestModel=${hit.full.body?.model}, expected=${expected}`);
  }
  return hit;
}
