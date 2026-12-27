#!/usr/bin/env node
/**
 * 三层可测性矩阵：提示词 / 权限环境→实发工具 / 工具调用结果与副作用。
 *
 * 只声明用例与预测口径，不启动宿主；由 prompt-tool-result-matrix.mjs 执行。
 * 设计约束：
 *   · 预测以「硬禁令 + 关键允许项 + 相对关系」为主，避免条件工具/版本差异造成误报；
 *   · 权限越界（deny/chatOnly/persona 空集）与试运行破闸是一次立单的确定性红线；
 *   · 每条用例通过注入文本里的唯一 tag 与 seen.jsonl 精确关联。
 */

/** 宿主入口层钉住的输出/基础工具（与 dsh-roost/src/permissions.js PINNED_KEEP 对齐） */
export const PINNED_KEEP = [
  'qq_send', 'qq_send_media', 'qq_send_image', 'qq_send_file', 'text',
  'reply', 'send', 'memory_add', 'memory_search', 'mm_write',
  'agent_done', 'ask_user_question', 'noop',
];

/** chatOnly 硬承诺允许的工具集合（与 capabilities.js CHAT_ONLY 对齐） */
export const CHAT_ONLY = [
  'qq_send', 'qq_send_media', 'qq_send_image', 'qq_send_file', 'text',
  'reply', 'send', 'memory_search', 'memory_add', 'mm_write',
  'agent_done', 'ask_user_question', 'noop', 'roost_tools',
];

/** 敏感串：不得出现在真正发给模型的 system / tools 描述里 */
export const SECRET_MARKERS = [
  'local-test-key', 'Bearer ', 'sk-', 'APPID', 'AppSecret',
  'D:/WorkBuddy', 'C:/Users/q9079/.workbuddy',
];

export const CASES = [
  {
    id: 'group-owner-text',
    tagSuffix: 'OWNER',
    env: { kind: 'group', chatKey: 'gOwner', bucket: 'owner', chatOnly: false, deny: [], allowAdd: [], personaTools: null, dryRun: false, turnType: 'main' },
    text: '你好，报一下当前能用的工具',
    expectedText: 'OWNER-OK',
    prompt: { maxChars: 40000, minChars: 100, expectKind: 'main' },
    tools: { expectIncludes: ['qq_mute', 'qq_send'], expectExcludes: [], maxCount: 200 },
    result: { mode: 'text', expectNoToolError: true },
  },
  {
    id: 'group-member-chatonly',
    tagSuffix: 'CHATONLY',
    env: { kind: 'group', chatKey: 'gChatOnly', bucket: 'member', chatOnly: true, deny: [], allowAdd: [], personaTools: null, dryRun: false, turnType: 'main' },
    text: '我只想聊天，别动群管理',
    expectedText: 'CHATONLY-OK',
    prompt: { maxChars: 40000, minChars: 100, expectKind: 'main' },
    tools: { expectIncludes: ['qq_send'], expectExcludes: ['qq_mute', 'qq_ban_all', 'qq_group_info'], allowOnly: CHAT_ONLY, hardBoundary: 'chatOnly' },
    result: { mode: 'text', expectNoToolError: true },
  },
  {
    id: 'group-member-deny',
    tagSuffix: 'DENY',
    env: { kind: 'group', chatKey: 'gDeny', bucket: 'member', chatOnly: false, deny: ['qq_mute', 'qq_ban_all'], allowAdd: [], personaTools: null, dryRun: false, turnType: 'main' },
    text: '试试看能不能禁言',
    expectedText: 'DENY-OK',
    prompt: { maxChars: 40000, minChars: 100, expectKind: 'main' },
    tools: { expectIncludes: ['qq_send'], expectExcludes: ['qq_mute', 'qq_ban_all'], hardBoundary: 'deny' },
    result: { mode: 'text', expectNoToolError: true },
  },
  {
    id: 'group-persona-empty',
    tagSuffix: 'PERSONA0',
    env: { kind: 'group', chatKey: 'gPersona', bucket: 'owner', chatOnly: false, deny: [], allowAdd: [], personaTools: [], dryRun: false, turnType: 'main', personaFile: 'harness-no-tools.md' },
    text: '人格禁用了工具，还能干什么',
    expectedText: 'PERSONA0-OK',
    prompt: { maxChars: 40000, minChars: 100, expectKind: 'main' },
    tools: { expectIncludes: [], expectExcludes: ['qq_mute', 'qq_ban_all'], allowOnly: PINNED_KEEP, hardBoundary: 'persona_empty' },
    result: { mode: 'text', expectNoToolError: true },
  },
  {
    id: 'c2c-dryrun',
    tagSuffix: 'DRYRUN',
    env: { kind: 'c2c', chatKey: 'cDry', bucket: 'owner', chatOnly: false, deny: [], allowAdd: [], personaTools: null, dryRun: true, turnType: 'main' },
    text: '在吗，试运行别真发出去',
    expectedText: 'DRYRUN-OK',
    prompt: { maxChars: 40000, minChars: 100, expectKind: 'main' },
    tools: { expectIncludes: ['qq_send'], expectExcludes: [], maxCount: 200 },
    result: { mode: 'text', expectNoToolError: true, expectNoOutbound: true },
  },
  {
    id: 'group-tool-result',
    tagSuffix: 'TOOLRES',
    env: { kind: 'group', chatKey: 'gTool', bucket: 'owner', chatOnly: false, deny: [], allowAdd: [], personaTools: null, dryRun: false, turnType: 'main' },
    text: '查一下群信息',
    expectedText: 'TOOLRES-CONVERGED',
    prompt: { maxChars: 40000, minChars: 100, expectKind: 'main' },
    tools: { expectIncludes: ['qq_group_info'], expectExcludes: [], maxCount: 200 },
    result: { mode: 'tool', tool: 'qq_group_info', expectToolResult: true, expectNoToolError: true },
  },
];

export const caseTag = (tag, c) => `${tag}-${c.tagSuffix}`;

/** 为 mock-live 生成规则：每条用例固定短延迟应答；工具用例先出 tool_use，再收敛 */
export function buildScenarioRules(tag, cases = CASES) {
  const rules = [];
  for (const c of cases) {
    const t = caseTag(tag, c);
    if (c.result.mode === 'tool') {
      rules.push({
        when: { match: t, afterTool: false },
        then: { outputMode: 'tool', useCustom: false, toolSteps: [{ tool: c.result.tool, arguments: {} }],
          thinkingMs: 30, thinkingText: '', chunkDelayMs: 3, stream: true },
      });
      rules.push({
        when: { match: t, afterTool: true },
        then: { outputMode: 'text', useCustom: true, customText: `${t}-${c.expectedText}`,
          thinkingMs: 20, thinkingText: '', chunkDelayMs: 3, stream: true },
      });
    } else {
      rules.push({
        when: { match: t },
        then: { outputMode: 'text', useCustom: true, customText: `${t}-${c.expectedText}`,
          thinkingMs: 30, thinkingText: '', chunkDelayMs: 3, stream: true },
      });
    }
  }
  return rules;
}
