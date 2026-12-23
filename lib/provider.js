import fs from 'node:fs';
import path from 'node:path';
import { providerBaseUrl, LLMSPY_BASE } from './paths.js';

/**
 * 在隔离的 fixture DSH_HOME 中写入 mock provider patch。
 * 绝不改主人真实 ~/.dsh 配置。
 *
 * 关键口径：DSH 实际加载的是 <DSH_HOME>/data/dsh-home/profiles/desktop/cordis.patch.yml，
 * 不是 <DSH_HOME>/profiles/desktop/cordis.patch.yml。写错位置时请求仍可靠
 * DEEPSEEK_BASE_URL 打到 mock，但界面/请求会沿用内置 deepseek-flash 模型名。
 */
export function writeMockProviderPatch(fixtureHome, scenarioId, profile = 'desktop') {
  const dir = path.join(fixtureHome, 'data', 'dsh-home', 'profiles', profile);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'cordis.patch.yml');
  if (fs.existsSync(file)) {
    const backup = `${file}.bak-roost-test`;
    if (!fs.existsSync(backup)) fs.copyFileSync(file, backup);
  }
  const baseURL = providerBaseUrl(scenarioId);
  const doc = [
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
    '            contextWindow: 128000', '            maxTokens: 8192', '',
  ].join('\n');
  fs.writeFileSync(file, doc, 'utf8');
  return { file, baseURL, llmspy: LLMSPY_BASE };
}
