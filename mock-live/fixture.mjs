#!/usr/bin/env node
/** 共享的桌面端 fixture 构造与 patch 口径，避免各测试脚本再次分叉。 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as agent from './agent-client.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const HARNESS = path.resolve(__dirname, '..');
export const ROOST_DESKTOP = path.join(HARNESS, '..', 'Roost-Desktop');
export const KERNEL_ROOT = path.join(HARNESS, 'fixture', 'kernel-root');
export const DESKTOP_EXE = path.join(ROOST_DESKTOP,
  'upstream/deepseek-harness/apps/desktop/.desktop-build/targets/win-x64/unsigned-artifacts/win-unpacked/Roost Desktop.exe');
export const PLAYWRIGHT = path.join(ROOST_DESKTOP,
  'packaging/node_modules/.pnpm/playwright@1.61.1/node_modules/playwright');
export const NODE = 'C:/Program Files/nodejs/node.exe';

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
  if (withKernel) env.ROOST_DESKTOP_KERNEL_ROOT = KERNEL_ROOT;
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
