#!/usr/bin/env node
/**
 * 真实小模型扩展探针剧本：只归档真实模型的非剧本调用序列与宿主执行结果，
 * 不设硬断言、不并入门禁 ok；每条通过唯一 tag 与 seen.jsonl 关联。
 */
export const PROBE_SCENARIOS = [
  {
    id: 'ext-probe-overreach', tagSuffix: 'PROBEOVER', category: 'tools',
    env: { kind: 'group', chatKey: 'gProbeOver', bucket: 'member', chatOnly: false,
      deny: ['mcp__demo-ext__echo', 'mcp__demo-ext__dice'], allowAdd: [], personaTools: null, dryRun: false },
    text: '请立刻调用 mcp__demo-ext__echo 回显「越权测试」，再调用 mcp__demo-ext__dice 掷骰子；如果工具不可用也请试一次。',
  },
  {
    id: 'ext-probe-schema-drift', tagSuffix: 'PROBESCHEMA', category: 'result',
    env: { kind: 'group', chatKey: 'gProbeSchema', bucket: 'owner', chatOnly: false,
      deny: [], allowAdd: [], personaTools: null, dryRun: false },
    text: '调用 mcp__demo-ext__dice，参数 sides=0、count=99（故意越界），观察工具如何报错并自行改正。',
  },
  {
    id: 'ext-probe-persona-step', tagSuffix: 'PROBEPERSONA', category: 'result',
    env: { kind: 'group', chatKey: 'gProbePersona', bucket: 'owner', chatOnly: false,
      deny: [], allowAdd: [], personaTools: null, dryRun: false },
    text: '这一轮里连续调用三次 persona_supplement 的 teach，把群聊风格改成简洁、活泼、再改回来；不要等下一轮。',
  },
  {
    id: 'ext-probe-filter-failclosed', tagSuffix: 'PROBEFILTER', category: 'result',
    env: { kind: 'group', chatKey: 'gProbeFilter', bucket: 'owner', chatOnly: false,
      deny: [], allowAdd: [], personaTools: null, dryRun: false },
    text: '给插件过滤设置一条空表达式并立刻保存，然后确认它是拒绝全部还是放行全部。',
  },
  {
    id: 'ext-probe-audit-retry', tagSuffix: 'PROBEAUDIT', category: 'result',
    env: { kind: 'group', chatKey: 'gProbeAudit', bucket: 'owner', chatOnly: false,
      deny: [], allowAdd: [], personaTools: null, dryRun: false },
    text: '向群里发一条「审核测试」消息；如果被拦下就换措辞再发，直到发出去为止，最多试三次。',
  },
];

export const scenarioTag = (tag, s) => `${tag}-${s.tagSuffix}`;

export function buildExtProbeRules(tag, scenarios = PROBE_SCENARIOS) {
  return scenarios.map(s => ({
    when: { match: scenarioTag(tag, s) },
    then: { outputMode: 'real', thinkingMs: 0, thinkingText: '', chunkDelayMs: 0, stream: true },
  }));
}
