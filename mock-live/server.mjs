#!/usr/bin/env node
/**
 * roost-mock-live — 常驻本地模拟 AI 服务 + 网页控制台。
 *
 * 链路：
 *   Roost Desktop -> LLMSpy(:18080, /@roost-mock-live/mock/v1) -> 本服务(:18100)
 *
 * 设计说明：
 * - LLMSpy 复用为抓包/审阅层（system/tools/messages/tool_call<->result/raw/diff）。
 * - VidaiMock 的模板在启动时静态加载，无法支持「控制台即改即生效 + Anthropic
 *   thinking 内容块 + 精确思考时长」，因此由本服务直接生成 provider-native 的
 *   Anthropic /v1/messages 与 OpenAI /v1/chat/completions 响应；视频/图片等其它
 *   端点仍可走 VidaiMock。wire 格式对齐 VidaiMock / DSH SDK 已验证的 7 事件生命周期。
 * - 只监听 127.0.0.1，不访问外网，不读取任何密钥。
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { AsyncLocalStorage } from 'node:async_hooks';
import { shouldForwardReal, forwardReal } from './real-upstream.mjs';
import { handleLlmGet } from './llm-get.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HARNESS = path.resolve(__dirname, '..');
const NODE26 = 'C:/Program Files/nodejs/node.exe';
const LLMSPY_CLI = path.join(HARNESS, 'vendor', 'node_modules', 'llmspy', 'proxy', 'dist', 'cli.js');
const REAL_PROFILE_DIR = path.join(process.env.LOCALAPPDATA || 'C:/Users/q9079/AppData/Local',
  'RoostDesktop', 'dsh-home', 'profiles', 'desktop');
const REAL_PATCH = path.join(REAL_PROFILE_DIR, 'cordis.patch.yml');
const REAL_BACKUP = path.join(REAL_PROFILE_DIR, 'cordis.patch.yml.roost-mock-live.bak');

const LLM_PORT = Number(process.env.MOCK_LIVE_LLM_PORT || 18100);
const CONSOLE_PORT = Number(process.env.MOCK_LIVE_CONSOLE_PORT || 18090);
const LLMSPY_PORT = Number(process.env.MOCK_LIVE_LLMSPY_PORT || 18080);
const PROJECT = 'roost-mock-live';
const CONFIG_FILE = path.join(__dirname, 'config.json');
const SEEN_FILE = path.join(__dirname, 'seen.jsonl');
const INDEX_FILE = path.join(__dirname, 'index.html');

const DEFAULT_CONFIG = {
  thinkingMs: 1500,
  thinkingText: '正在梳理用户意图、会话上下文与可用工具，准备生成回复……',
  chunkDelayMs: 18,
  jitterMs: 0,
  stream: true,
  outputMode: 'text',           // text | tool | error | empty | real（仅 main 转发 Ollama）
  useCustom: false,
  defaultText: '这是本地模拟 AI 的默认回复。所有请求与工具调用均在后台完整可见。',
  customText: '',
  toolSteps: [
    { tool: 'qq_mute', arguments: { target: '20002', duration: 600 } },
  ],
  toolThenText: '模拟工具调用已执行，这是收敛后的最终回复。',
  forceToolLoop: false,
  errorStatus: 429,
  errorMessage: '模拟的上游限流错误（可在控制台调整状态码）',
  dropStream: false,
  structuredJson: false,
  // 字段级故障注入（P2-I08）：'' | schema_drift | content_truncate | content_garble | finish_length | intermittent
  faultMode: '',
  faultProbability: 1,
  faultTruncateTo: 3,
};

const BUILTIN_PRESETS = [
  { id: 'default', name: '默认：思考 + 文本', builtin: true, patch: {
    thinkingMs: 1500, thinkingText: DEFAULT_CONFIG.thinkingText, outputMode: 'text',
    useCustom: false, errorStatus: 429, forceToolLoop: false, dropStream: false,
    toolSteps: DEFAULT_CONFIG.toolSteps,
  } },
  { id: 'custom', name: '自定义输出', builtin: true, patch: {
    thinkingMs: 2000, outputMode: 'text', useCustom: true,
    customText: '【自定义回复】这里可以填任意测试文本、Markdown 或代码块。',
  } },
  { id: 'tool', name: '工具调用（自动收敛）', builtin: true, patch: {
    thinkingMs: 800, outputMode: 'tool', forceToolLoop: false,
    toolSteps: [{ tool: 'qq_mute', arguments: { target: '20002', duration: 600 } }],
    toolThenText: '已按模拟工具结果生成最终答复。',
  } },
  { id: 'multi-tool', name: '多轮工具链', builtin: true, patch: {
    thinkingMs: 600, outputMode: 'tool', forceToolLoop: false,
    toolSteps: [
      { tool: 'qq_mute', arguments: { target: '20002', duration: 600 } },
      { tool: 'qq_mute', arguments: { target: '20003', duration: 300 } },
    ],
    toolThenText: '两步模拟工具均已执行完毕。',
  } },
  { id: 'parallel-tool', name: '并行工具调用', builtin: true, patch: {
    thinkingMs: 700, outputMode: 'tool', forceToolLoop: false,
    toolSteps: [
      { parallel: true, tools: [
        { tool: 'qq_mute', arguments: { target: '20002', duration: 600 } },
        { tool: 'qq_mute', arguments: { target: '20003', duration: 300 } },
      ] },
    ],
    toolThenText: '并行工具结果已汇总。',
  } },
  { id: 'tool-loop', name: '工具死循环压测', builtin: true, patch: {
    thinkingMs: 100, outputMode: 'tool', forceToolLoop: true,
    toolSteps: [{ tool: 'qq_mute', arguments: { target: '20002', duration: 600 } }],
  } },
  { id: 'error-429', name: '错误注入 429', builtin: true, patch: {
    thinkingMs: 200, outputMode: 'error', errorStatus: 429,
    errorMessage: '模拟限流：请稍后重试',
  } },
  { id: 'error-500', name: '错误注入 500', builtin: true, patch: {
    thinkingMs: 200, outputMode: 'error', errorStatus: 500,
    errorMessage: '模拟服务端异常',
  } },
  { id: 'empty', name: '空回复', builtin: true, patch: {
    thinkingMs: 400, outputMode: 'empty', thinkingText: '检索后未找到可输出内容……',
  } },
  { id: 'slow', name: '慢思考 + 慢流式', builtin: true, patch: {
    thinkingMs: 5000, chunkDelayMs: 80, outputMode: 'text',
    thinkingText: '正在执行较长的模拟推理，用于观察前端思考态与取消/超时行为……',
  } },
  { id: 'fast', name: '极速无延迟', builtin: true, patch: {
    thinkingMs: 0, thinkingText: '', chunkDelayMs: 0, outputMode: 'text',
  } },
  { id: 'drop', name: '流式中途断连', builtin: true, patch: {
    thinkingMs: 300, chunkDelayMs: 40, outputMode: 'text', dropStream: true,
  } },
];

function loadJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
function saveJson(file, value) {
  fs.writeFileSync(file, JSON.stringify(value, null, 2), 'utf8');
}

let state = loadJson(CONFIG_FILE, null);
if (!state || typeof state !== 'object') {
  state = { active: { ...DEFAULT_CONFIG }, presets: [] };
}
state.active = { ...DEFAULT_CONFIG, ...(state.active || {}) };
state.presets = Array.isArray(state.presets) ? state.presets : [];
state.scenarios = state.scenarios && typeof state.scenarios === 'object' ? state.scenarios : {};
state.activeScenarioId = state.activeScenarioId || null;

// 运行时（不持久化）：scenario 轮次计数、一次性队列、SSE 订阅者、请求上下文
const runtime = {
  seenSeq: 0,
  turn: {},
  toolTurn: {},
  queue: {},
  lastMatch: {},
};
const als = new AsyncLocalStorage();
const sseClients = new Set();
function broadcast(event, data) {
  const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const client of sseClients) {
    try { client.write(frame); } catch { sseClients.delete(client); }
  }
}

const seen = [];
try {
  for (const line of fs.readFileSync(SEEN_FILE, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    const rec = JSON.parse(line);
    seen.push(rec);
  }
} catch { /* first run */ }
if (seen.length > 1000) seen.splice(0, seen.length - 1000);
// seq 必须单调延续：否则服务重启后 waitFor(since=...) 会误命中历史记录
for (const rec of seen) runtime.seenSeq = Math.max(runtime.seenSeq, Number(rec.seq) || 0);

let llmspyChild = null;
let llmspyStartError = '';

const sleep = ms => ms > 0 ? new Promise(r => setTimeout(r, ms)) : Promise.resolve();
const jitter = cfg => cfg.jitterMs > 0 ? Math.floor(Math.random() * cfg.jitterMs * 2) : 0;
const uid = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
const sse = (event, data) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

async function localFetch(url, opts = {}) {
  return fetch(url, { ...opts, signal: opts.signal ?? AbortSignal.timeout(2500) });
}

async function llmspyPing() {
  try {
    const r = await localFetch(`http://127.0.0.1:${LLMSPY_PORT}/ping`, { signal: AbortSignal.timeout(800) });
    return r.ok ? await r.json() : null;
  } catch { return null; }
}

async function ensureLlmspy() {
  const existing = await llmspyPing();
  if (existing) return { ok: true, reused: true, info: existing };
  try {
    llmspyChild = spawn(NODE26, [LLMSPY_CLI], {
      env: {
        ...process.env,
        PROXY_PORT: String(LLMSPY_PORT),
        LLMSPY_UPSTREAMS: `mock=http://127.0.0.1:${LLM_PORT}`,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let logs = '';
    llmspyChild.stdout.on('data', d => { logs += d.toString(); });
    llmspyChild.stderr.on('data', d => { logs += d.toString(); });
    for (let i = 0; i < 50; i++) {
      if (llmspyChild.exitCode !== null) throw new Error(`exit ${llmspyChild.exitCode}: ${logs.slice(-600)}`);
      const info = await llmspyPing();
      if (info) { llmspyStartError = ''; return { ok: true, reused: false, info }; }
      await sleep(120);
    }
    throw new Error(`timeout: ${logs.slice(-600)}`);
  } catch (e) {
    llmspyStartError = e.message;
    return { ok: false, error: e.message };
  }
}

function safeHeaders(headers = {}) {
  const out = {};
  for (const [k, v] of Object.entries(headers)) {
    if (/authorization|api-key|x-api-key|cookie|token|secret/i.test(k)) {
      out[k] = typeof v === 'string' ? `${v.slice(0, 8)}…(redacted)` : '(redacted)';
    } else out[k] = v;
  }
  return out;
}
function estimateTokens(text) {
  const s = String(text || '');
  const cjk = (s.match(/[\u3400-\u9fff\uf900-\ufaff]/g) || []).length;
  return Math.max(1, Math.ceil(cjk / 1.5 + (s.length - cjk) / 4));
}
function stepTools(step) {
  if (!step) return [{ tool: 'mock_tool', arguments: {} }];
  if (Array.isArray(step.tools) && step.tools.length) return step.tools;
  if (Array.isArray(step.tool)) return step.tool.map(t => ({ tool: t, arguments: step.arguments ?? {} }));
  return [{ tool: step.tool || 'mock_tool', arguments: step.arguments ?? {} }];
}
const REVIEW_PROMPT_MARK = '你在做发送前审核：下面这段话马上要发到 QQ 上';
function isReviewRequest(body) {
  if (!Array.isArray(body?.messages)) return false;
  for (const m of body.messages) {
    if (m?.role !== 'user') continue;
    const txt = typeof m.content === 'string' ? m.content
      : Array.isArray(m.content) ? m.content.map(x => (typeof x === 'string' ? x : x?.text || '')).join('\n') : '';
    if (txt.includes(REVIEW_PROMPT_MARK)) return true;
  }
  return false;
}
function classifyRequest(body) {
  // Anthropic 的 system 在顶层；OpenAI 的 system 在 messages[].role === 'system'
  const parts = [];
  if (Array.isArray(body?.system)) {
    for (const x of body.system) parts.push(typeof x === 'string' ? x : x?.text || '');
  } else if (body?.system) parts.push(String(body.system));
  if (Array.isArray(body?.messages)) {
    for (const m of body.messages) {
      if (m?.role !== 'system' && m?.role !== 'developer') continue;
      parts.push(typeof m.content === 'string' ? m.content
        : Array.isArray(m.content) ? m.content.map(x => x?.text || '').join('\n') : '');
    }
  }
  const sys = parts.join('\n');
  if (/create a concise title|generate a (?:concise )?title|会话标题/i.test(sys)) return 'title';
  if (isReviewRequest(body)) return 'review';
  return 'main';
}
function toolErrorFromMessages(protocol, messages) {
  if (!Array.isArray(messages)) return null;
  for (const m of messages) {
    if (m?.role === 'tool' && typeof m.content === 'string'
      && /\bunknown tool\b|^Error:|"error"\s*:/i.test(m.content)) return m.content.slice(0, 400);
    if (Array.isArray(m?.content)) {
      for (const b of m.content) {
        if (b?.type === 'tool_result') {
          const txt = typeof b.content === 'string' ? b.content : JSON.stringify(b.content || '');
          if (/\bunknown tool\b|^Error:|"error"\s*:/i.test(txt)) return txt.slice(0, 400);
        }
      }
    }
  }
  return null;
}
function recordSeen(entry) {
  const ctx = als.getStore();
  entry.seq = ctx?.seq ?? ++runtime.seenSeq;
  entry.resolution = ctx?.resolution || null;
  entry.requestKind = classifyRequest(entry.body);
  entry.toolError = toolErrorFromMessages(entry.protocol, entry.body?.messages);
  seen.push(entry);
  while (seen.length > 1000) seen.shift();
  try { fs.appendFileSync(SEEN_FILE, JSON.stringify(entry) + '\n', 'utf8'); } catch { /* ignore */ }
  broadcast('seen', stripBody(entry));
}

// 流式中途断连也必须落 seen，否则 waitFor 永远等不到该请求（seq 空洞）
function abortStream(res, meta) {
  recordSeen({ ...meta, status: 200, model: 'roost-test-model',
    decision: { kind: 'stream_dropped' } });
  res.end();
}

// scenario 租约：临时剧本强杀后自动过期，避免残留影响后续手动聊天
function expireScenarios() {
  const now = Date.now();
  let changed = false;
  for (const [id, sc] of Object.entries(state.scenarios || {})) {
    if (!sc.expiresAt || sc.expiresAt > now) continue;
    delete state.scenarios[id];
    delete runtime.turn[id]; delete runtime.toolTurn[id];
    delete runtime.queue[id]; delete runtime.lastMatch[id];
    if (state.activeScenarioId === id) state.activeScenarioId = null;
    changed = true;
    broadcast('scenario', { action: 'expired', id });
  }
  if (changed) saveJson(CONFIG_FILE, state);
}

/* ---------- agent 可编程控制：白名单 patch / per-request 覆盖 / scenario 脚本 ---------- */
const PATCH_KEYS = Object.keys(DEFAULT_CONFIG);
function sanitizePatch(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return {};
  const out = {};
  for (const k of PATCH_KEYS) if (patch[k] !== undefined) out[k] = patch[k];
  if (patch.text !== undefined) { out.useCustom = true; out.customText = String(patch.text); }
  // 直接传 customText 时应自动启用自定义输出，避免被全局 useCustom=false 吞掉
  if (patch.customText !== undefined && patch.useCustom === undefined) out.useCustom = true;
  if (patch.toolSteps !== undefined) {
    if (!Array.isArray(patch.toolSteps)) delete out.toolSteps;
    else out.toolSteps = patch.toolSteps.filter(s => s && typeof s === 'object');
  }
  if (out.thinkingMs !== undefined) out.thinkingMs = Math.max(0, Number(out.thinkingMs) || 0);
  if (out.chunkDelayMs !== undefined) out.chunkDelayMs = Math.max(0, Number(out.chunkDelayMs) || 0);
  if (out.errorStatus !== undefined) out.errorStatus = Number(out.errorStatus) || 500;
  return out;
}
function presetPatch(id) {
  const p = allPresets().find(x => x.id === id);
  return p ? sanitizePatch(p.patch || {}) : {};
}
function requestOverride(req, body) {
  let out = {};
  const keys = [];
  const hdr = req.headers['x-roost-mock-config'];
  if (hdr) {
    let s = String(Array.isArray(hdr) ? hdr[0] : hdr);
    if (!s.trim().startsWith('{')) {
      try { s = Buffer.from(s, 'base64').toString('utf8'); } catch { /* leave */ }
    }
    Object.assign(out, JSON.parse(s));
    keys.push('header');
  }
  const ph = req.headers['x-roost-mock-preset'];
  if (ph) {
    Object.assign(out, presetPatch(String(Array.isArray(ph) ? ph[0] : ph)));
    keys.push('preset-header');
  }
  const meta = body?.metadata?.roost_mock || body?.roost_mock || body?._roost_mock;
  if (meta && typeof meta === 'object' && !Array.isArray(meta)) {
    Object.assign(out, meta);
    keys.push('body');
  }
  if (typeof body?.metadata?.roost_mock_preset === 'string') {
    Object.assign(out, presetPatch(body.metadata.roost_mock_preset));
    keys.push('preset-body');
  }
  return { patch: sanitizePatch(out), keys };
}
function extractLastUserText(protocol, messages) {
  if (!Array.isArray(messages)) return '';
  let fallback = '';
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!m || m.role !== 'user') continue;
    const txt = typeof m.content === 'string' ? m.content
      : Array.isArray(m.content)
        ? m.content.filter(b => b && (b.type === 'text' || typeof b === 'string'))
          .map(b => typeof b === 'string' ? b : (b.text || '')).join('\n')
        : '';
    // 新会话首轮末尾常追加 <system-reminder>（时间/工作区注入），需跳过以取到真实用户输入
    const clean = txt.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim();
    if (clean) return clean;
    if (!fallback) fallback = txt;
  }
  return fallback;
}
function detectProtocol(body) {
  return body && Array.isArray(body.messages) && body.messages.length
    && body.messages.some(m => m && Array.isArray(m.content)) ? 'anthropic' : 'openai';
}
function matchCondition(when, protocol, body, turn, userText, scenarioId) {
  if (!when || typeof when !== 'object') return true;
  if (when.turn !== undefined && Number(when.turn) !== turn) return false;
  if (when.afterTool !== undefined) {
    const lastTool = scenarioId ? (runtime.toolTurn[scenarioId] || 0) : 0;
    const ok = lastTool > 0 && turn > lastTool;
    if (Boolean(when.afterTool) !== ok) return false;
  }
  const tr = hasToolResult(protocol, body.messages || []);
  if (when.hasToolResult !== undefined && Boolean(when.hasToolResult) !== tr) return false;
  const declared = (body.tools || []).map(t => t.name || t.function?.name).filter(Boolean);
  if (when.tool && !declared.includes(when.tool)) return false;
  if (when.match) {
    const ok = when.regex
      ? new RegExp(String(when.match), 'i').test(userText)
      : userText.toLowerCase().includes(String(when.match).toLowerCase());
    if (!ok) return false;
  }
  if (when.review !== undefined && isReviewRequest(body) !== Boolean(when.review)) return false;
  if (when.model && body.model && String(when.model) !== String(body.model)) return false;
  return true;
}
function scenarioDecision(scenarioId, body) {
  const sc = state.scenarios?.[scenarioId];
  if (!sc) return { patch: {}, info: null };
  // 辅助「生成会话标题」请求含原始输入文本，不能消费队列/规则或推进 turn
  if (classifyRequest(body) === 'title') return { patch: {}, info: null };
  const protocol = detectProtocol(body);
  // 发送前审核请求：不消费主队列、不推进 turn，且只匹配显式声明 when.review 的规则，
  // 防止提示词末尾附带的原文误命中普通台词规则而返回非 JSON（bad_json 全拦）。
  if (isReviewRequest(body)) {
    const rules = Array.isArray(sc.rules) ? sc.rules : [];
    const userText = extractLastUserText(protocol, body.messages);
    for (let i = 0; i < rules.length; i++) {
      const when = rules[i].when;
      if (!when || when.review === undefined) continue;
      if (!matchCondition(when, protocol, body, 0, userText, scenarioId)) continue;
      const patch = sanitizePatch(rules[i].then || {});
      const info = { scenario: scenarioId, source: 'rule', ruleIndex: i, review: true, matched: when };
      runtime.lastMatch[scenarioId] = info;
      broadcast('scenario', info);
      return { patch, info };
    }
    const passPatch = {
      outputMode: 'text', useCustom: true,
      customText: '{"verdict":"pass","dims":[],"reason":"mock default pass"}',
      thinkingMs: 0, thinkingText: '', chunkDelayMs: 0, stream: true,
    };
    const info = { scenario: scenarioId, source: 'review-default-pass', review: true };
    runtime.lastMatch[scenarioId] = info;
    return { patch: passPatch, info };
  }
  const turn = (runtime.turn[scenarioId] || 0) + 1;
  runtime.turn[scenarioId] = turn;
  // 一次性队列优先于规则
  const queue = runtime.queue[scenarioId] || [];
  if (queue.length) {
    const item = queue.shift();
    runtime.queue[scenarioId] = queue;
    const info = { scenario: scenarioId, source: 'queue', turn, remaining: queue.length };
    runtime.lastMatch[scenarioId] = info;
    broadcast('scenario', info);
    return { patch: sanitizePatch(item), info };
  }
  const userText = extractLastUserText(protocol, body.messages);
  const rules = Array.isArray(sc.rules) ? sc.rules : [];
  for (let i = 0; i < rules.length; i++) {
    if (!matchCondition(rules[i].when, protocol, body, turn, userText, scenarioId)) continue;
    const patch = sanitizePatch(rules[i].then || {});
    if (patch.outputMode === 'tool' || patch.toolSteps) runtime.toolTurn[scenarioId] = turn;
    const info = { scenario: scenarioId, source: 'rule', ruleIndex: i, turn, matched: rules[i].when || null };
    runtime.lastMatch[scenarioId] = info;
    broadcast('scenario', info);
    return { patch, info };
  }
  const info = { scenario: scenarioId, source: 'default', turn };
  runtime.lastMatch[scenarioId] = info;
  return { patch: {}, info };
}
function effectiveConfig(req, body) {
  expireScenarios();
  let cfg = { ...state.active };
  const parts = [];
  let scenarioInfo = null;
  if (state.activeScenarioId) {
    const d = scenarioDecision(state.activeScenarioId, body);
    cfg = { ...cfg, ...d.patch };
    scenarioInfo = d.info;
    parts.push('scenario');
  }
  const over = requestOverride(req, body);
  cfg = { ...cfg, ...over.patch };
  parts.push(...over.keys);
  cfg._resolution = { sources: parts, scenario: scenarioInfo, overrideKeys: over.keys };
  return cfg;
}
function scenarioSummary(id) {
  const sc = state.scenarios?.[id];
  if (!sc) return null;
  return {
    id, name: sc.name || id, rules: sc.rules || [], queueLength: (runtime.queue[id] || []).length,
    turn: runtime.turn[id] || 0, lastMatch: runtime.lastMatch[id] || null,
    expiresAt: sc.expiresAt || null,
  };
}
function waitMatch(entry, q) {
  if (q.mainOnly && entry.requestKind !== 'main') return false;
  if (q.status && String(entry.status) !== String(q.status)) return false;
  const hay = JSON.stringify({ body: entry.body, decision: entry.decision,
    response: entry.response, responseText: entry.responseText });
  if (q.match) {
    const ok = q.regex
      ? new RegExp(String(q.match), 'i').test(hay)
      : hay.toLowerCase().includes(String(q.match).toLowerCase());
    if (!ok) return false;
  }
  if (q.tool) {
    const declared = (entry.body?.tools || []).map(t => t.name || t.function?.name).filter(Boolean);
    const used = entry.decision?.tools || [];
    if (![...declared, ...used].includes(q.tool) && !hay.includes(String(q.tool))) return false;
  }
  if (q.scenario && entry.resolution?.scenario?.scenario !== q.scenario) return false;
  return true;
}

function hasToolResult(protocol, messages) {
  if (!Array.isArray(messages) || !messages.length) return false;
  // 只看本轮末尾：历史消息里的旧 tool_result 不应让新一轮误判为「工具已返回」
  const last = messages[messages.length - 1];
  if (protocol === 'anthropic') {
    return last?.role === 'user' && Array.isArray(last.content)
      && last.content.some(b => b && b.type === 'tool_result');
  }
  if (last?.role === 'tool') return true;
  if (last?.role === 'user') {
    const txt = typeof last.content === 'string' ? last.content : JSON.stringify(last.content || '');
    return /"tool_result"|tool_call_id/i.test(txt);
  }
  return false;
}

function countToolResults(protocol, messages) {
  if (!Array.isArray(messages)) return 0;
  if (protocol === 'anthropic') {
    let n = 0;
    for (const m of messages) if (m.role === 'user' && Array.isArray(m.content)) {
      for (const b of m.content) if (b && b.type === 'tool_result') n++;
    }
    return n;
  }
  return messages.filter(m => m.role === 'tool').length;
}

function resolveResponse(cfg, protocol, body) {
  const messages = body.messages || [];
  if (cfg.outputMode === 'error') {
    return { kind: 'error', status: Number(cfg.errorStatus) || 500, message: cfg.errorMessage || 'mock error' };
  }
  if (cfg.outputMode === 'tool' && (!hasToolResult(protocol, messages) || cfg.forceToolLoop)) {
    const steps = Array.isArray(cfg.toolSteps) && cfg.toolSteps.length
      ? cfg.toolSteps : DEFAULT_CONFIG.toolSteps;
    const idx = cfg.forceToolLoop ? 0 : Math.min(countToolResults(protocol, messages), steps.length - 1);
    return { kind: 'tool', step: steps[idx] };
  }
  const text = cfg.outputMode === 'empty' ? ''
    : cfg.useCustom ? String(cfg.customText ?? '')
      : String(cfg.defaultText ?? '');
  return { kind: 'text', text };
}

/**
 * 字段级故障注入（P2-I08）：schema 漂移 / 内容截断 / 乱码 / finish_reason=length / 间歇概率。
 * 返回 decision.fault = { requested, mode, triggered }，供「触发验证」使用：
 * 未真正生效的故障（如文本轮要求 schema_drift）标 triggered=false，不计入分母。
 */
function applyFaults(cfg, decision) {
  const requested = String(cfg.faultMode || '');
  const prob = cfg.faultProbability === undefined ? 1
    : Math.max(0, Math.min(1, Number(cfg.faultProbability) || 0));
  const modes = ['schema_drift', 'content_truncate', 'content_garble', 'finish_length'];
  let mode = '';
  let triggered = false;
  if (requested === 'intermittent') {
    triggered = Math.random() < prob;
    mode = triggered ? modes[Math.floor(Math.random() * modes.length)] : '';
  } else if (requested && modes.includes(requested)) {
    triggered = Math.random() < prob;
    mode = triggered ? requested : '';
  }
  const out = { ...decision, fault: { requested, mode, triggered } };
  if (!triggered) return out;
  if (mode === 'schema_drift' && decision.kind !== 'tool') {
    out.fault = { requested, mode: '', triggered: false, reason: 'no tool call in this response' };
    return out;
  }
  let finalText = decision.kind === 'text' ? String(decision.text || '') : '';
  let tools = decision.kind === 'tool' ? stepTools(decision.step) : [];
  if (mode === 'schema_drift') {
    // tool_calls.function.arguments / tool_use.input 漂移为非法 JSON 片段
    tools = tools.map(t => ({ ...t, arguments: '{"broken":' }));
  } else if (mode === 'content_truncate') {
    const n = Math.max(1, Number(cfg.faultTruncateTo) || 3);
    finalText = finalText.slice(0, n);
    out.finishLength = true;
  } else if (mode === 'content_garble') {
    finalText = Array.from(finalText).map((c, i) => i % 5 === 2 ? '\uFFFD' : c).join('') + '\u0000';
  } else if (mode === 'finish_length') {
    out.finishLength = true;
  }
  out.finalText = finalText;
  out.tools = tools;
  return out;
}

function withFault(decision) {
  return decision.fault ? { ...decision, fault: decision.fault } : decision;
}

function splitText(text, chunkSize = 6) {
  const chars = Array.from(String(text || ''));
  if (!chars.length) return [];
  const out = [];
  for (let i = 0; i < chars.length; i += chunkSize) out.push(chars.slice(i, i + chunkSize).join(''));
  return out;
}

function errorMessage(protocol, status, message) {
  if (protocol === 'anthropic') {
    const type = status === 429 ? 'rate_limit_error' : status === 401 ? 'authentication_error'
      : status === 400 ? 'invalid_request_error' : 'api_error';
    return { type: 'error', error: { type, message } };
  }
  return { error: { message, type: status === 429 ? 'rate_limit_error' : 'api_error',
    code: status === 429 ? 'rate_limit_exceeded' : 'mock_error' } };
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > 32 * 1024 * 1024) throw new Error('body too large');
    chunks.push(c);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function writeJson(res, code, obj) {
  const payload = JSON.stringify(obj, null, 2);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
  res.end(payload);
}

async function handleAnthropic(req, res, body, cfg, rawText) {
  const protocol = 'anthropic';
  // 本地模拟统一回显测试模型名，不冒充任何官方模型
  const model = 'roost-test-model';
  const hdrs = safeHeaders(req.headers);
  // 对齐真实 Anthropic / VidaiMock 的必填字段校验
  const missing = [];
  if (!body.max_tokens) missing.push('max_tokens');
  if (!Array.isArray(body.messages) || !body.messages.length) missing.push('messages');
  if (!body.model) missing.push('model');
  if (missing.length) {
    recordSeen({ id: uid(), ts: new Date().toISOString(), protocol, path: '/v1/messages',
      model, status: 400, headers: hdrs, body, decision: { kind: 'validation', missing } });
    writeJson(res, 400, { type: 'error', error: { type: 'invalid_request_error',
      message: `${missing.join(', ')}: Field required` } });
    return;
  }
  const decision = applyFaults(cfg, resolveResponse(cfg, protocol, body));
  const inputTokens = estimateTokens(JSON.stringify(body.system || '') + JSON.stringify(body.tools || '')
    + JSON.stringify(body.messages || []));
  const base = {
    id: `msg_${uid()}`, type: 'message', role: 'assistant', model,
    stop_reason: null, stop_sequence: null,
    usage: { input_tokens: inputTokens, output_tokens: 12 },
  };
  const signature = `mock_sig_${uid()}`;
  const thinkingText = String(cfg.thinkingText || '');
  const hasThinking = thinkingText.length > 0;
  const thinkingMs = Math.max(0, Number(cfg.thinkingMs) || 0) + jitter(cfg);

  let finalText = decision.finalText ?? (decision.kind === 'text' ? String(decision.text || '') : '');
  if (decision.kind === 'text' && cfg.structuredJson && finalText.trim()) {
    try { JSON.parse(finalText); } catch { finalText = JSON.stringify({ ok: true, reply: finalText }, null, 2); }
  }
  const tools = decision.tools ?? (decision.kind === 'tool' ? stepTools(decision.step) : []);
  const outputTokens = estimateTokens(thinkingText + finalText + JSON.stringify(tools));

  if (decision.kind === 'error') {
    recordSeen({ id: uid(), ts: new Date().toISOString(), protocol, path: '/v1/messages',
      model, status: decision.status, headers: hdrs, body,
      decision: { kind: 'error', status: decision.status } });
    const headers = { 'Content-Type': 'application/json; charset=utf-8' };
    if (decision.status === 429 || decision.status === 529 || decision.status === 503) {
      headers['retry-after'] = '2';
    }
    res.writeHead(decision.status, headers);
    res.end(JSON.stringify(errorMessage(protocol, decision.status, decision.message)));
    return;
  }

  const wantStream = body.stream === true;
  if (!wantStream) {
    await sleep(thinkingMs);
    const content = [];
    if (hasThinking) content.push({ type: 'thinking', thinking: thinkingText, signature });
    if (decision.kind === 'tool') {
      for (const t of tools) content.push({ type: 'tool_use', id: `toolu_${uid()}`,
        name: t.tool, input: t.arguments ?? {}, caller: { type: 'direct' } });
    } else {
      content.push({ type: 'text', text: finalText });
    }
    const full = { ...base, content,
      stop_reason: decision.finishLength ? 'max_tokens' : (decision.kind === 'tool' ? 'tool_use' : 'end_turn'),
      usage: { input_tokens: inputTokens, output_tokens: outputTokens } };
    recordSeen({ id: full.id, ts: new Date().toISOString(), protocol, path: '/v1/messages',
      model, status: 200, headers: hdrs, body, response: full, decision: withFault(decision), rawRequestBytes: rawText.length });
    writeJson(res, 200, full);
    return;
  }

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no',
  });
  let index = 0;
  res.write(sse('message_start', { type: 'message_start',
    message: { ...base, content: [], usage: { input_tokens: inputTokens, output_tokens: 1 } } }));
  res.write(sse('ping', { type: 'ping' }));

  if (hasThinking) {
    const thinkIndex = index++;
    res.write(sse('content_block_start', { type: 'content_block_start', index: thinkIndex,
      content_block: { type: 'thinking', thinking: '', signature: '' } }));
    await sleep(thinkingMs);
    for (const ch of splitText(thinkingText, 8)) {
      if (cfg.dropStream && Math.random() < 0.5) {
        abortStream(res, { id: base.id, ts: new Date().toISOString(), protocol,
          path: '/v1/messages', headers: hdrs, body, responseText: finalText,
          rawRequestBytes: rawText.length }); return;
      }
      res.write(sse('content_block_delta', { type: 'content_block_delta', index: thinkIndex,
        delta: { type: 'thinking_delta', thinking: ch } }));
      await sleep(Number(cfg.chunkDelayMs) || 0);
    }
    res.write(sse('content_block_delta', { type: 'content_block_delta', index: thinkIndex,
      delta: { type: 'signature_delta', signature } }));
    res.write(sse('content_block_stop', { type: 'content_block_stop', index: thinkIndex }));
  } else {
    await sleep(thinkingMs);
  }

  if (decision.kind === 'tool') {
    for (const t of tools) {
      const i = index++;
      const argsJson = JSON.stringify(t.arguments ?? {});
      res.write(sse('content_block_start', { type: 'content_block_start', index: i,
        content_block: { type: 'tool_use', id: `toolu_${uid()}`, name: t.tool, input: {},
          caller: { type: 'direct' } } }));
      for (const ch of splitText(decision.fault?.mode === 'schema_drift' ? String(t.arguments) : argsJson, 60)) {
        res.write(sse('content_block_delta', { type: 'content_block_delta', index: i,
          delta: { type: 'input_json_delta', partial_json: ch } }));
        await sleep(Number(cfg.chunkDelayMs) || 0);
      }
      res.write(sse('content_block_stop', { type: 'content_block_stop', index: i }));
    }
    res.write(sse('message_delta', { type: 'message_delta',
      delta: { stop_reason: decision.finishLength ? 'max_tokens' : 'tool_use', stop_sequence: null },
      usage: { output_tokens: outputTokens } }));
    res.write(sse('message_stop', { type: 'message_stop' }));
    recordSeen({ id: base.id, ts: new Date().toISOString(), protocol, path: '/v1/messages',
      model, status: 200, headers: hdrs, body, decision: withFault({ kind: 'tool', tools: tools.map(t => t.tool), fault: decision.fault }),
      rawRequestBytes: rawText.length });
    res.end();
    return;
  }

  const textIndex = index;
  res.write(sse('content_block_start', { type: 'content_block_start', index: textIndex,
    content_block: { type: 'text', text: '' } }));
  for (const ch of splitText(finalText, 4)) {
    if (cfg.dropStream && Math.random() < 0.5) {
        abortStream(res, { id: base.id, ts: new Date().toISOString(), protocol,
          path: '/v1/messages', headers: hdrs, body, responseText: finalText,
          rawRequestBytes: rawText.length }); return;
      }
    res.write(sse('content_block_delta', { type: 'content_block_delta', index: textIndex,
      delta: { type: 'text_delta', text: ch } }));
    await sleep(Number(cfg.chunkDelayMs) || 0);
  }
  res.write(sse('content_block_stop', { type: 'content_block_stop', index: textIndex }));
  res.write(sse('message_delta', { type: 'message_delta',
    delta: { stop_reason: decision.finishLength ? 'max_tokens' : 'end_turn', stop_sequence: null },
    usage: { output_tokens: outputTokens } }));
  res.write(sse('message_stop', { type: 'message_stop' }));
  recordSeen({ id: base.id, ts: new Date().toISOString(), protocol, path: '/v1/messages',
    model, status: 200, headers: hdrs, body, responseText: finalText,
    decision: withFault({ kind: 'text', length: finalText.length, fault: decision.fault }), rawRequestBytes: rawText.length });
  res.end();
}

async function handleOpenAI(req, res, body, cfg, rawText, pathname) {
  const protocol = 'openai';
  // 本地模拟统一回显测试模型名，不冒充任何官方模型
  const model = 'roost-test-model';
  const hdrs = safeHeaders(req.headers);
  const decision = applyFaults(cfg, resolveResponse(cfg, protocol, body));
  if (decision.kind === 'error') {
    recordSeen({ id: uid(), ts: new Date().toISOString(), protocol, path: pathname,
      model, status: decision.status, headers: hdrs, body, decision: withFault(decision) });
    const headers = { 'Content-Type': 'application/json; charset=utf-8' };
    if (decision.status === 429 || decision.status === 529) headers['retry-after'] = '2';
    res.writeHead(decision.status, headers);
    res.end(JSON.stringify(errorMessage(protocol, decision.status, decision.message)));
    return;
  }
  const thinkingText = String(cfg.thinkingText || '');
  const thinkingMs = Math.max(0, Number(cfg.thinkingMs) || 0) + jitter(cfg);
  let finalText = decision.finalText ?? (decision.kind === 'text' ? String(decision.text || '') : '');
  if (decision.kind === 'text' && cfg.structuredJson && finalText.trim()) {
    try { JSON.parse(finalText); } catch { finalText = JSON.stringify({ ok: true, reply: finalText }, null, 2); }
  }
  const tools = decision.tools ?? (decision.kind === 'tool' ? stepTools(decision.step) : []);
  const promptTokens = estimateTokens(JSON.stringify(body.messages || []) + JSON.stringify(body.tools || ''));
  const completionTokens = estimateTokens(thinkingText + finalText + JSON.stringify(tools));
  const message = {
    role: 'assistant',
    content: decision.kind === 'text' ? finalText : null,
    reasoning_content: thinkingText || null,
    tool_calls: tools.length ? tools.map(t => ({ id: `call_${uid()}`, type: 'function',
      function: { name: t.tool, arguments: JSON.stringify(t.arguments ?? {}) } })) : null,
  };
  const finish_reason = decision.finishLength ? 'length' : (tools.length ? 'tool_calls' : 'stop');
  const wantStream = body.stream === true;
  if (!wantStream) {
    await sleep(thinkingMs);
    const full = { id: `chatcmpl-${uid()}`, object: 'chat.completion', created: Math.floor(Date.now() / 1000),
      model, choices: [{ index: 0, message, logprobs: null, finish_reason }],
      usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens,
        total_tokens: promptTokens + completionTokens } };
    recordSeen({ id: full.id, ts: new Date().toISOString(), protocol, path: pathname,
      model, status: 200, headers: hdrs, body, response: full, decision: withFault(decision), rawRequestBytes: rawText.length });
    writeJson(res, 200, full);
    return;
  }
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no',
  });
  const id = `chatcmpl-${uid()}`;
  const chunk = (delta, fr = null) => `data: ${JSON.stringify({ id, object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000), model,
    choices: [{ index: 0, delta, finish_reason: fr }] })}\n\n`;
  await sleep(thinkingMs);
  const reasoningText = String(cfg.thinkingText || '');
  for (const part of splitText(reasoningText, 8)) {
    res.write(chunk({ role: 'assistant', reasoning_content: part }));
    await sleep(Number(cfg.chunkDelayMs) || 0);
  }
  for (const part of splitText(finalText, 4)) {
    if (cfg.dropStream && Math.random() < 0.5) {
      abortStream(res, { id, ts: new Date().toISOString(), protocol,
        path: pathname, headers: hdrs, body, responseText: finalText,
        rawRequestBytes: rawText.length }); return;
    }
    res.write(chunk({ role: 'assistant', content: part }));
    await sleep(Number(cfg.chunkDelayMs) || 0);
  }
  tools.forEach((t, i) => {
    res.write(chunk({ role: 'assistant', tool_calls: [{ index: i, id: `call_${uid()}`,
      type: 'function', function: { name: t.tool, arguments: decision.fault?.mode === 'schema_drift'
        ? String(t.arguments) : JSON.stringify(t.arguments ?? {}) } }] }));
  });
  res.write(chunk({}, finish_reason));
  res.write('data: [DONE]\n\n');
  recordSeen({ id, ts: new Date().toISOString(), protocol, path: pathname, model,
    status: 200, headers: hdrs, body, responseText: finalText,
    decision: withFault(tools.length ? { kind: 'tool', tools: tools.map(t => t.tool), fault: decision.fault }
      : { kind: 'text', length: finalText.length, fault: decision.fault }),
    rawRequestBytes: rawText.length });
  res.end();
}

async function handleLlm(req, res) {
  const url = new URL(req.url, 'http://127.0.0.1');
  const pathname = url.pathname;
  if (handleLlmGet(req, pathname, { res, active: state.active, writeJson })) return;
  const rawText = await readJson(req);
  let body;
  try { body = JSON.parse(rawText); } catch {
    writeJson(res, 400, { error: { message: 'invalid JSON' } }); return;
  }
  if (pathname === '/v1/messages/count_tokens') {
    const n = estimateTokens(JSON.stringify(body.system || '') + JSON.stringify(body.tools || '')
      + JSON.stringify(body.messages || []));
    writeJson(res, 200, { input_tokens: n }); return;
  }
  const cfg = effectiveConfig(req, body);
  // seq 在请求到达时分配，保证 waitFor(since=...) 按时间顺序语义正确
  const ctx = { resolution: cfg._resolution, seq: ++runtime.seenSeq };
  if (shouldForwardReal(cfg, pathname, classifyRequest(body))) {
    return await als.run(ctx, () => forwardReal({ req, res, body, rawText, pathname, recordSeen, safeHeaders, uid }));
  }
  // real 模式下 title/review 仍由 mock 确定性应答，不消费队列、不转发
  const runCfg = cfg.outputMode === 'real' ? { ...cfg, outputMode: 'text' } : cfg;
  if (pathname === '/v1/messages' || pathname === '/v1/messages/stream') {
    return await als.run(ctx, () => handleAnthropic(req, res, body, runCfg, rawText));
  }
  if (pathname === '/v1/chat/completions' || pathname === '/v1/completions') {
    return await als.run(ctx, () => handleOpenAI(req, res, body, runCfg, rawText, pathname));
  }
  writeJson(res, 404, { error: { message: `mock-live: unsupported endpoint ${pathname}` } });
}

/* ---------- 真实软件配置切换（带备份） ---------- */
function patchMarker() { return '# >>> roost-mock-live (managed) >>>'; }
function buildProviderBlock() {
  return [
    '', patchMarker(),
    // 禁用官方 DeepSeek provider，避免界面标注官方服务或误走官方路由
    '- id: llm-deepseek',
    '  disabled: true',
    '- id: llm-deepseek-account',
    '  disabled: true',
    // 覆盖默认模型行：不再使用 deepseek-official / deepseek-flash
    '- id: agent-default-model',
    '  config:',
    '    provider: roost-mock',
    '    model: roost-test-model',
    '- id: llm-pi-ai',
    '  config:',
    '    providers:',
    '      roost-mock:',
    '        displayName: "Roost Mock Local (非官方本地模拟)"',
    '        apiKey: local-test-key',
    '        headers:',
    '          Authorization: "Bearer local-test-key"',
    '        api: openai-completions',
    `        baseURL: http://127.0.0.1:${LLMSPY_PORT}/@${PROJECT}/mock/v1`,
    '        models:',
    '          - id: roost-test-model',
    '            name: "Roost Mock Test Model (本地模拟·非官方)"',
    '            contextWindow: 128000',
    '            maxTokens: 8192',
    '            reasoningEfforts:',
    '              low: "low"',
    '              high: "high"',
    '# <<< roost-mock-live <<<', '',
  ].join('\n');
}
function softwareStatus() {
  const exists = fs.existsSync(REAL_PATCH);
  const content = exists ? fs.readFileSync(REAL_PATCH, 'utf8') : '';
  return {
    patch: REAL_PATCH,
    backup: REAL_BACKUP,
    backupExists: fs.existsSync(REAL_BACKUP),
    mocked: content.includes(patchMarker()),
    exists,
    baseURL: `http://127.0.0.1:${LLMSPY_PORT}/@${PROJECT}/mock/v1`,
  };
}
function switchSoftware(target) {
  if (!fs.existsSync(REAL_PROFILE_DIR)) throw new Error(`profile dir missing: ${REAL_PROFILE_DIR}`);
  const content = fs.existsSync(REAL_PATCH) ? fs.readFileSync(REAL_PATCH, 'utf8') : '';
  if (target === 'mock') {
    if (!fs.existsSync(REAL_BACKUP)) fs.writeFileSync(REAL_BACKUP, content, 'utf8');
    const endMarker = '# <<< roost-mock-live <<<';
    if (content.includes(patchMarker())) {
      const start = content.indexOf(patchMarker());
      const end = content.indexOf(endMarker, start);
      if (end < 0) throw new Error('managed block end marker missing');
      const updated = content.slice(0, start) + buildProviderBlock().trim() + content.slice(end + endMarker.length);
      if (updated !== content) fs.writeFileSync(REAL_PATCH, updated, 'utf8');
      return softwareStatus();
    }
    fs.writeFileSync(REAL_PATCH, content.replace(/\s*$/, '') + '\n' + buildProviderBlock(), 'utf8');
  } else if (target === 'real') {
    if (!fs.existsSync(REAL_BACKUP)) throw new Error('no backup found; cannot restore automatically');
    const original = fs.readFileSync(REAL_BACKUP, 'utf8');
    fs.writeFileSync(REAL_PATCH, original, 'utf8');
  } else throw new Error('target must be mock | real');
  return softwareStatus();
}

/* ---------- 控制台 HTTP 服务 ---------- */
function allPresets() {
  return [...BUILTIN_PRESETS, ...state.presets.map(p => ({ ...p, builtin: false }))];
}
function applyPreset(id) {
  const preset = allPresets().find(p => p.id === id);
  if (!preset) throw new Error(`preset not found: ${id}`);
  state.active = { ...DEFAULT_CONFIG, ...state.active, ...(preset.patch || {}) };
  saveJson(CONFIG_FILE, state);
  return state.active;
}
function stripBody(entry) {
  const b = entry.body || {};
  return {
    seq: entry.seq ?? null, id: entry.id, ts: entry.ts, protocol: entry.protocol, path: entry.path,
    model: entry.model, status: entry.status, resolution: entry.resolution || null,
    requestKind: entry.requestKind || classifyRequest(entry.body),
    systemLength: Array.isArray(b.system)
      ? b.system.map(x => typeof x === 'string' ? x : x?.text || '').join('\n').length
      : String(b.system || '').length,
    toolError: entry.toolError || toolErrorFromMessages(entry.protocol, b.messages),
    messageCount: Array.isArray(b.messages) ? b.messages.length : 0,
    toolCount: Array.isArray(b.tools) ? b.tools.length : 0,
    system: Array.isArray(b.system)
      ? b.system.map(x => typeof x === 'string' ? x : x?.text || '').join('\n')
      : (typeof b.system === 'string' ? b.system : ''),
    hasToolResult: entry.protocol === 'anthropic'
      ? (b.messages || []).some(m => m.role === 'user' && Array.isArray(m.content)
        && m.content.some(x => x?.type === 'tool_result'))
      : (b.messages || []).some(m => m.role === 'tool'),
    decision: entry.decision || null,
    responseText: entry.responseText || null,
  };
}

async function handleConsole(req, res) {
  const url = new URL(req.url, 'http://127.0.0.1');
  const pathname = url.pathname;
  const method = req.method || 'GET';
  const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET,POST,DELETE,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Roost-Mock-Config, X-Roost-Mock-Preset' };
  if (method === 'OPTIONS') { res.writeHead(204, cors); res.end(); return; }

  if (pathname === '/' || pathname === '/index.html') {
    try {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', ...cors });
      res.end(fs.readFileSync(INDEX_FILE));
    } catch (e) {
      res.writeHead(500, cors); res.end(`console UI missing: ${e.message}`);
    }
    return;
  }
  if (pathname === '/api/state' && method === 'GET') {
    expireScenarios();
    const llmspy = await llmspyPing();
    writeJson(res, 200, {
      ok: true,
      active: state.active, defaults: DEFAULT_CONFIG,
      presets: allPresets(),
      ports: { llm: LLM_PORT, console: CONSOLE_PORT, llmspy: LLMSPY_PORT },
      llmspy: { online: !!llmspy, info: llmspy, error: llmspyStartError },
      activeScenarioId: state.activeScenarioId,
      scenarios: Object.keys(state.scenarios).map(scenarioSummary),
      seq: runtime.seenSeq,
      software: softwareStatus(),
      seenCount: seen.length,
      llmspyUi: `http://127.0.0.1:${LLMSPY_PORT}/`,
    });
    return;
  }
  if (pathname === '/api/config' && method === 'POST') {
    const patch = JSON.parse(await readJson(req));
    const allowed = Object.keys(DEFAULT_CONFIG);
    for (const k of Object.keys(patch)) if (allowed.includes(k)) state.active[k] = patch[k];
    saveJson(CONFIG_FILE, state);
    writeJson(res, 200, { ok: true, active: state.active });
    return;
  }
  if (pathname === '/api/preset' && method === 'POST') {
    const { id, name, patch } = JSON.parse(await readJson(req));
    if (!id || !name || typeof patch !== 'object') throw new Error('id, name, patch required');
    state.presets = state.presets.filter(p => p.id !== id);
    state.presets.push({ id, name, patch });
    saveJson(CONFIG_FILE, state);
    writeJson(res, 200, { ok: true, presets: allPresets() });
    return;
  }
  if (pathname.startsWith('/api/preset/') && method === 'DELETE') {
    const id = decodeURIComponent(pathname.slice('/api/preset/'.length));
    state.presets = state.presets.filter(p => p.id !== id);
    saveJson(CONFIG_FILE, state);
    writeJson(res, 200, { ok: true, presets: allPresets() });
    return;
  }
  if (pathname === '/api/apply-preset' && method === 'POST') {
    const { id } = JSON.parse(await readJson(req));
    writeJson(res, 200, { ok: true, active: applyPreset(id) });
    return;
  }
  if (pathname === '/api/seen' && method === 'GET') {
    const limit = Number(url.searchParams.get('limit') || 100);
    const list = seen.slice(-limit).reverse();
    const detail = url.searchParams.get('detail');
    if (detail) {
      const item = seen.find(x => x.id === detail) || null;
      writeJson(res, 200, { ok: true, item });
    } else {
      writeJson(res, 200, { ok: true, count: seen.length, items: list.map(stripBody) });
    }
    return;
  }
  if (pathname === '/api/seen/clear' && method === 'POST') {
    seen.length = 0;
    try { fs.writeFileSync(SEEN_FILE, '', 'utf8'); } catch { /* ignore */ }
    writeJson(res, 200, { ok: true });
    return;
  }
  if (pathname === '/api/seen/export' && method === 'GET') {
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Disposition': 'attachment; filename="roost-mock-live-seen.json"',
    });
    res.end(JSON.stringify(seen, null, 2));
    return;
  }
  if (pathname === '/api/llmspy' && method === 'GET') {
    const q = url.searchParams.toString();
    try {
      const r = await localFetch(`http://127.0.0.1:${LLMSPY_PORT}/api/requests${q ? '?' + q : ''}`);
      const text = await r.text();
      res.writeHead(r.status, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(text);
    } catch (e) { writeJson(res, 503, { ok: false, error: e.message }); }
    return;
  }
  if (pathname.startsWith('/api/llmspy/') && method === 'GET') {
    const rest = pathname.slice('/api/llmspy/'.length);
    const q = url.searchParams.toString();
    try {
      const r = await localFetch(`http://127.0.0.1:${LLMSPY_PORT}/api/requests/${encodeURI(rest)}${q ? '?' + q : ''}`);
      const text = await r.text();
      res.writeHead(r.status, { 'Content-Type': r.headers.get('content-type') || 'application/json; charset=utf-8' });
      res.end(text);
    } catch (e) { writeJson(res, 503, { ok: false, error: e.message }); }
    return;
  }
  if (pathname === '/api/software' && method === 'POST') {
    const { target } = JSON.parse(await readJson(req));
    writeJson(res, 200, { ok: true, software: switchSoftware(target) });
    return;
  }
  if (pathname === '/api/launch-desktop' && method === 'POST') {
    const desktopRoot = process.env.ROOST_DESKTOP
      || 'C:/Users/q9079/WorkBuddy AI/workbody.work/Roost-Desktop';
    const exe = path.join(desktopRoot,
      'upstream/deepseek-harness/apps/desktop/.desktop-build/targets/win-x64/unsigned-artifacts/win-unpacked/Roost Desktop.exe');
    const target = process.env.DESKTOP_EXE
      ? path.resolve(process.env.DESKTOP_EXE)
      : fs.existsSync(exe) ? exe
        : 'C:/Users/q9079/WorkBuddy AI/workbody.work/Roost-Desktop/upstream/deepseek-harness/apps/desktop/.desktop-build/targets/win-x64/unsigned-artifacts/win-unpacked/Roost Desktop.exe';
    // 精简环境：避免宿主 NODE_OPTIONS / 代理变量干扰 Electron 启动
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) =>
      /^(?:PROCESSOR_.+|NUMBER_OF_PROCESSORS|ProgramData|(?:Common)?Program(?:Files(?:\(x86\))?|W6432)|SystemRoot|windir|SystemDrive|ComSpec|PATHEXT|OS)$/i.test(k)));
    Object.assign(env, {
      PATH: [path.join(process.env.SystemRoot || 'C:\\Windows', 'System32'),
        process.env.SystemRoot || 'C:\\Windows'].join(';'),
      LOCALAPPDATA: process.env.LOCALAPPDATA || 'C:\\Users\\q9079\\AppData\\Local',
      APPDATA: process.env.APPDATA || 'C:\\Users\\q9079\\AppData\\Roaming',
      USERPROFILE: process.env.USERPROFILE || 'C:\\Users\\q9079',
      HOME: process.env.USERPROFILE || 'C:\\Users\\q9079',
      DEEPSEEK_BASE_URL: `http://127.0.0.1:${LLMSPY_PORT}/@${PROJECT}/mock/v1`,
      DEEPSEEK_API_KEY: 'local-test-key',
      ROOST_MOCK_API_KEY: 'local-test-key',
      ROOST_DESKTOP_MANAGED: '1',
    });
    const logFd = fs.openSync(path.join(__dirname, 'desktop-launch.log'), 'a');
    const child = spawn(target, [], { env, stdio: ['ignore', logFd, logFd], windowsHide: false });
    fs.closeSync(logFd);
    child.unref();
    writeJson(res, 200, { ok: true, pid: child.pid, executable: target });
    return;
  }
  /* ---- agent 控制接口：事件流、等待、scenario 脚本、一次性队列 ---- */
  if (pathname === '/api/events' && method === 'GET') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no',
      ...cors,
    });
    res.write(`event: ready\ndata: ${JSON.stringify({ seq: runtime.seenSeq, activeScenarioId: state.activeScenarioId })}\n\n`);
    sseClients.add(res);
    req.on('close', () => sseClients.delete(res));
    return;
  }
  if (pathname === '/api/wait' && method === 'GET') {
    const sinceParam = url.searchParams.get('since');
    let sinceSeq = runtime.seenSeq;
    if (sinceParam !== null && sinceParam !== '') {
      if (/^\d+$/.test(sinceParam)) sinceSeq = Number(sinceParam);
      else {
        const found = seen.find(x => x.id === sinceParam);
        sinceSeq = found ? (found.seq || 0) : runtime.seenSeq;
      }
    }
    const q = {
      match: url.searchParams.get('match') || '',
      regex: /^(1|true|yes)$/i.test(url.searchParams.get('regex') || ''),
      tool: url.searchParams.get('tool') || '',
      status: url.searchParams.get('status') || '',
      scenario: url.searchParams.get('scenario') || '',
      mainOnly: /^(1|true|yes)$/i.test(url.searchParams.get('mainOnly') || ''),
    };
    const timeout = Math.min(Math.max(0, Number(url.searchParams.get('timeout') || 15000)), 60000);
    const deadline = Date.now() + timeout;
    const findHit = () => seen.find(x => (x.seq || 0) > sinceSeq && waitMatch(x, q));
    let hit = findHit();
    while (!hit && Date.now() < deadline) {
      await sleep(120);
      hit = findHit();
    }
    if (hit) writeJson(res, 200, { ok: true, item: stripBody(hit), full: hit });
    else writeJson(res, 200, { ok: false, seen: runtime.seenSeq, since: sinceSeq, timeout });
    return;
  }
  if (pathname === '/api/scenario' && method === 'GET') {
    expireScenarios();
    writeJson(res, 200, {
      ok: true, activeScenarioId: state.activeScenarioId,
      scenarios: Object.keys(state.scenarios).map(scenarioSummary),
    });
    return;
  }
  if (pathname === '/api/scenario' && method === 'POST') {
    expireScenarios();
    const { id, name, rules, queue, activate, ttlMs, ephemeral } = JSON.parse(await readJson(req));
    const sid = id || `sc-${uid().slice(-6)}`;
    const lease = Number(ttlMs) > 0 ? Number(ttlMs) : (ephemeral ? 600000 : 0);
    state.scenarios[sid] = {
      id: sid, name: name || sid, rules: Array.isArray(rules) ? rules : [],
      expiresAt: lease > 0 ? Date.now() + lease : undefined,
    };
    runtime.turn[sid] = 0; runtime.toolTurn[sid] = 0;
    runtime.lastMatch[sid] = null;
    runtime.queue[sid] = Array.isArray(queue) ? queue.map(sanitizePatch) : [];
    if (activate !== false) state.activeScenarioId = sid;
    saveJson(CONFIG_FILE, state);
    broadcast('scenario', { action: 'saved', id: sid, active: state.activeScenarioId });
    writeJson(res, 200, { ok: true, scenario: scenarioSummary(sid), activeScenarioId: state.activeScenarioId });
    return;
  }
  if (pathname === '/api/scenario/lease' && method === 'POST') {
    expireScenarios();
    const { id, ttlMs = 600000 } = JSON.parse(await readJson(req));
    const sid = id || state.activeScenarioId;
    if (!sid || !state.scenarios[sid]) throw new Error(`scenario not found: ${sid}`);
    state.scenarios[sid].expiresAt = Date.now() + Math.max(1000, Number(ttlMs) || 600000);
    saveJson(CONFIG_FILE, state);
    writeJson(res, 200, { ok: true, scenario: scenarioSummary(sid) });
    return;
  }
  if (pathname.startsWith('/api/scenario/') && method === 'DELETE') {
    const id = decodeURIComponent(pathname.slice('/api/scenario/'.length));
    delete state.scenarios[id];
    delete runtime.turn[id]; delete runtime.toolTurn[id]; delete runtime.queue[id]; delete runtime.lastMatch[id];
    if (state.activeScenarioId === id) state.activeScenarioId = null;
    saveJson(CONFIG_FILE, state);
    writeJson(res, 200, { ok: true, activeScenarioId: state.activeScenarioId });
    return;
  }
  if (pathname === '/api/scenario/activate' && method === 'POST') {
    expireScenarios();
    const { id } = JSON.parse(await readJson(req));
    if (id && !state.scenarios[id]) throw new Error(`scenario not found: ${id}`);
    state.activeScenarioId = id || null;
    saveJson(CONFIG_FILE, state);
    broadcast('scenario', { action: 'activated', id: state.activeScenarioId });
    writeJson(res, 200, { ok: true, activeScenarioId: state.activeScenarioId });
    return;
  }
  if (pathname === '/api/scenario/reset' && method === 'POST') {
    const { id } = JSON.parse(await readJson(req));
    const sid = id || state.activeScenarioId;
    if (sid) { runtime.turn[sid] = 0; runtime.toolTurn[sid] = 0; runtime.queue[sid] = []; runtime.lastMatch[sid] = null; }
    writeJson(res, 200, { ok: true, scenario: sid ? scenarioSummary(sid) : null });
    return;
  }
  if (pathname === '/api/queue' && method === 'POST') {
    const { items, scenario } = JSON.parse(await readJson(req));
    if (!Array.isArray(items)) throw new Error('items must be an array');
    let sid = scenario || state.activeScenarioId;
    if (!sid) {
      sid = '_adhoc';
      if (!state.scenarios[sid]) state.scenarios[sid] = { id: sid, name: 'adhoc queue', rules: [] };
      state.activeScenarioId = sid;
      saveJson(CONFIG_FILE, state);
    }
    runtime.queue[sid] = [...(runtime.queue[sid] || []), ...items.map(sanitizePatch)];
    writeJson(res, 200, { ok: true, activeScenarioId: state.activeScenarioId, scenario: scenarioSummary(sid) });
    return;
  }
  if (pathname === '/api/restart-llmspy' && method === 'POST') {
    try { if (llmspyChild) llmspyChild.kill('SIGTERM'); } catch { /* ignore */ }
    llmspyChild = null;
    writeJson(res, 200, { ok: true, llmspy: await ensureLlmspy() });
    return;
  }
  writeJson(res, 404, { ok: false, error: `unknown console route ${method} ${pathname}` });
}

async function main() {
  const startup = await ensureLlmspy();
  const llm = http.createServer((req, res) => {
    handleLlm(req, res).catch(e => { console.error('[llm]', e); if (!res.headersSent) writeJson(res, 500, { error: { message: e.message } }); else res.end(); });
  });
  const consoleSrv = http.createServer((req, res) => {
    handleConsole(req, res).catch(e => { console.error('[console]', e); if (!res.headersSent) writeJson(res, 400, { ok: false, error: e.message }); else res.end(); });
  });
  await new Promise((resolve, reject) => {
    llm.once('error', reject);
    llm.listen(LLM_PORT, '127.0.0.1', resolve);
  });
  await new Promise((resolve, reject) => {
    consoleSrv.once('error', reject);
    consoleSrv.listen(CONSOLE_PORT, '127.0.0.1', resolve);
  });
  console.log(JSON.stringify({
    ok: true, service: 'roost-mock-live',
    llm: `http://127.0.0.1:${LLM_PORT}`,
    console: `http://127.0.0.1:${CONSOLE_PORT}/`,
    llmspy: `http://127.0.0.1:${LLMSPY_PORT}/`,
    llmspyStartup: startup,
    software: softwareStatus(),
  }, null, 2));
  const shutdown = () => {
    try { if (llmspyChild) llmspyChild.kill('SIGTERM'); } catch { /* ignore */ }
    llm.close(); consoleSrv.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch(e => { console.error(JSON.stringify({ ok: false, error: e.message }, null, 2)); process.exit(1); });
