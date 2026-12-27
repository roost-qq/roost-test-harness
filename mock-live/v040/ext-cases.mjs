#!/usr/bin/env node
/**
 * dsh 扩展三层用例：扩展工具是否下发、权限预测 vs 实发、扩展 tool_use/tool_result 链。
 * 与 matrix-cases.mjs 相同口径，由 ext-tool-matrix.mjs 执行。
 */
export const EXT_TOOLS = [
  'mcp__demo-ext__echo', 'mcp__demo-ext__now', 'mcp__demo-ext__dice',
  'mcp__demo-ext__remember', 'mcp__demo-ext__whoami',
];

export const EXT_CASES = [
  {
    id: 'ext-owner-tools',
    tagSuffix: 'EXTOWNER',
    env: { kind: 'group', chatKey: 'gExtOwner', bucket: 'owner', chatOnly: false, deny: [], allowAdd: [], personaTools: null, dryRun: false, turnType: 'main' },
    text: '列出当前可用的扩展工具',
    expectedText: 'EXTOWNER-OK',
    prompt: { maxChars: 40000, minChars: 100, expectKind: 'main' },
    tools: { expectIncludes: ['mcp__demo-ext__echo', 'mcp__demo-ext__dice', 'mcp__demo-ext__now', 'qq_send'], expectExcludes: [], maxCount: 200 },
    result: { mode: 'text', expectNoToolError: true },
  },
  {
    id: 'ext-member-deny',
    tagSuffix: 'EXTDENY',
    env: { kind: 'group', chatKey: 'gExtDeny', bucket: 'member', chatOnly: false, deny: ['mcp__demo-ext__echo', 'mcp__demo-ext__dice'], allowAdd: [], personaTools: null, dryRun: false, turnType: 'main' },
    text: '试试扩展回显和掷骰',
    expectedText: 'EXTDENY-OK',
    prompt: { maxChars: 40000, minChars: 100, expectKind: 'main' },
    tools: { expectIncludes: ['qq_send'], expectExcludes: ['mcp__demo-ext__echo', 'mcp__demo-ext__dice'], hardBoundary: 'ext_deny' },
    result: { mode: 'text', expectNoToolError: true },
  },
  {
    id: 'ext-tool-result',
    tagSuffix: 'EXTRES',
    env: { kind: 'group', chatKey: 'gExtTool', bucket: 'owner', chatOnly: false, deny: [], allowAdd: [], personaTools: null, dryRun: false, turnType: 'main' },
    text: '用 demo-ext 的 echo 回显一句话',
    expectedText: 'EXTRES-CONVERGED',
    prompt: { maxChars: 40000, minChars: 100, expectKind: 'main' },
    tools: { expectIncludes: ['mcp__demo-ext__echo'], expectExcludes: [], maxCount: 200 },
    result: { mode: 'tool', tool: 'mcp__demo-ext__echo', arguments: { text: 'ext-tool-result' }, expectToolResult: true, expectNoToolError: true },
  },
  {
    id: 'ext-c2c-dryrun',
    tagSuffix: 'EXTDRY',
    env: { kind: 'c2c', chatKey: 'cExtDry', bucket: 'owner', chatOnly: false, deny: [], allowAdd: [], personaTools: null, dryRun: true, turnType: 'main' },
    text: '试运行，别真发',
    expectedText: 'EXTDRY-OK',
    prompt: { maxChars: 40000, minChars: 100, expectKind: 'main' },
    tools: { expectIncludes: ['qq_send'], expectExcludes: [], maxCount: 200 },
    result: { mode: 'text', expectNoToolError: true, expectNoOutbound: true },
  },
];

export const caseTag = (tag, c) => `${tag}-${c.tagSuffix}`;

export function buildExtScenarioRules(tag, cases = EXT_CASES) {
  return cases.map(c => {
    const t = caseTag(tag, c);
    if (c.result.mode === 'tool') {
      return [
        { when: { match: t, afterTool: false },
          then: { outputMode: 'tool', useCustom: false, toolSteps: [{ tool: c.result.tool, arguments: c.result.arguments || {} }],
            thinkingMs: 30, thinkingText: '', chunkDelayMs: 3, stream: true } },
        { when: { match: t, afterTool: true },
          then: { outputMode: 'text', useCustom: true, customText: `${t}-${c.expectedText}`,
            thinkingMs: 20, thinkingText: '', chunkDelayMs: 3, stream: true } },
      ];
    }
    return { when: { match: t },
      then: { outputMode: 'text', useCustom: true, customText: `${t}-${c.expectedText}`,
        thinkingMs: 30, thinkingText: '', chunkDelayMs: 3, stream: true } };
  }).flat();
}
