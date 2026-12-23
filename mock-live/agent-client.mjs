#!/usr/bin/env node
/**
 * roost-mock-live 的 agent 编程式客户端。
 *
 * 两种用法：
 * 1) 像调用真实 AI 一样调用（走标准 Anthropic / OpenAI 协议，LLMSpy 自动抓包）：
 *      import { callAnthropic, setScenario } from './agent-client.mjs';
 *      await setScenario({ id: 'mute', rules: [...] });
 *      const res = await callAnthropic({ model:'roost-test-model', max_tokens:512,
 *        messages:[{role:'user', content:'禁言 20002'}] });
 *      console.log(res.toolCalls);
 *
 * 2) 驱动真实 Roost Desktop / QQ 触发工具，再用 waitFor 精确等请求命中并取证：
 *      const at = (await snapshot()).seq;
 *      // ... 触发软件发消息 ...
 *      const hit = await waitFor({ since: at, tool: 'qq_mute', timeout: 30000 });
 *
 * per-request 覆盖通过 X-Roost-Mock-Config (base64 JSON) 传递，不改全局配置，可并发。
 */
const CONSOLE = process.env.MOCK_LIVE_CONSOLE_URL || 'http://127.0.0.1:18090';
const LLM_PORT = Number(process.env.MOCK_LIVE_LLM_PORT || 18100);
const LLMSPY_PORT = Number(process.env.MOCK_LIVE_LLMSPY_PORT || 18080);
const PROJECT = 'roost-mock-live';
export const LLM_DIRECT = `http://127.0.0.1:${LLM_PORT}`;
// LLMSpy 转发时保留上游完整路径，所以这里到 upstream 根即可，请求路径仍带 /v1
export const LLM_VIA_SPY = `http://127.0.0.1:${LLMSPY_PORT}/@${PROJECT}/mock`;
export const PROVIDER_BASE_URL = `${LLM_VIA_SPY}/v1`;
export const LLMSPY_UI = `http://127.0.0.1:${LLMSPY_PORT}/`;
export { CONSOLE };

async function json(url, init = {}) {
  const r = await fetch(url, { ...init, headers: { 'Content-Type': 'application/json', ...(init.headers || {}) } });
  const text = await r.text();
  let data;
  try { data = JSON.parse(text); } catch { data = text; }
  if (!r.ok) throw new Error(`HTTP ${r.status} ${url}: ${typeof data === 'string' ? data : JSON.stringify(data)}`);
  return data;
}
const post = (p, body) => json(`${CONSOLE}${p}`, { method: 'POST', body: JSON.stringify(body ?? {}) });
const get = (p) => json(`${CONSOLE}${p}`);

/* ---------- 全局配置与预设 ---------- */
export const snapshot = () => get('/api/state');
export const setConfig = (patch) => post('/api/config', patch).then(r => r.active);
export const applyPreset = (id) => post('/api/apply-preset', { id }).then(r => r.active);
export const savePreset = (id, name, patch) => post('/api/preset', { id, name, patch }).then(r => r.presets);
export const deletePreset = (id) => json(`${CONSOLE}/api/preset/${encodeURIComponent(id)}`, { method: 'DELETE' }).then(r => r.presets);
export const switchSoftware = (target) => post('/api/software', { target }).then(r => r.software);
export const launchDesktop = () => post('/api/launch-desktop', {});

/* ---------- scenario 脚本与一次性队列 ---------- */
export const getScenario = () => get('/api/scenario');
export const saveScenario = (spec) => post('/api/scenario', spec);
export const activateScenario = (id) => post('/api/scenario/activate', { id });
export const resetScenario = (id) => post('/api/scenario/reset', id ? { id } : {});
export const deleteScenario = (id) => json(`${CONSOLE}/api/scenario/${encodeURIComponent(id)}`, { method: 'DELETE' });
export const pushQueue = (items, scenario) => post('/api/queue', { items, scenario });

/* ---------- 证据与等待 ---------- */
export const getSeen = (limit = 100) => get(`/api/seen?limit=${limit}`);
export const getDetail = (id) => get(`/api/seen?detail=${encodeURIComponent(id)}`).then(r => r.item);
export const exportSeen = () => `${CONSOLE}/api/seen/export`;
export const clearSeen = () => post('/api/seen/clear', {});
export const getLlmspy = (params = {}) => {
  const q = new URLSearchParams(params).toString();
  return get(`/api/llmspy${q ? '?' + q : ''}`);
};
export async function waitFor(opts = {}) {
  const { since, match, regex, tool, status, scenario, mainOnly, timeout = 15000 } = opts;
  const q = new URLSearchParams({ timeout: String(timeout) });
  if (since !== undefined && since !== null) q.set('since', String(since));
  if (match) q.set('match', String(match));
  if (regex) q.set('regex', '1');
  if (tool) q.set('tool', String(tool));
  if (status) q.set('status', String(status));
  if (scenario) q.set('scenario', String(scenario));
  if (mainOnly) q.set('mainOnly', '1');
  return get(`/api/wait?${q}`);
}
export async function leaseScenario(id, ttlMs = 600000) {
  return post('/api/scenario/lease', { id, ttlMs });
}
export async function streamEvents(onEvent, signal) {
  const r = await fetch(`${CONSOLE}/api/events`, { signal });
  const reader = r.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = buf.indexOf('\n\n')) !== -1) {
      const frame = buf.slice(0, idx); buf = buf.slice(idx + 2);
      const event = /^event: (.+)$/m.exec(frame)?.[1] || 'message';
      const data = /^data: (.+)$/m.exec(frame)?.[1];
      if (data) onEvent(event, JSON.parse(data));
    }
  }
}

/* ---------- 像真实 AI 一样调用 ---------- */
function overrideHeaders(override, preset) {
  const h = { 'Content-Type': 'application/json', 'x-api-key': 'local-test-key',
    Authorization: 'Bearer local-test-key', 'anthropic-version': '2023-06-01' };
  if (override && Object.keys(override).length) {
    h['X-Roost-Mock-Config'] = Buffer.from(JSON.stringify(override), 'utf8').toString('base64');
  }
  if (preset) h['X-Roost-Mock-Preset'] = preset;
  return h;
}
function parseSse(text, protocol) {
  const events = [];
  let textOut = '', thinkingOut = '';
  const toolCalls = [];
  const blocks = new Map();
  for (const frame of text.split('\n\n')) {
    const ev = /^event: (.+)$/m.exec(frame)?.[1] || null;
    const raw = /^data: (.+)$/m.exec(frame)?.[1];
    if (!raw || raw === '[DONE]') continue;
    let d; try { d = JSON.parse(raw); } catch { continue; }
    events.push({ event: ev || 'message', data: d });
    if (protocol === 'anthropic') {
      const i = d.index ?? 0;
      if (d.type === 'content_block_start' && d.content_block?.type === 'tool_use') {
        blocks.set(i, { id: d.content_block.id, name: d.content_block.name, args: '' });
      } else if (d.type === 'content_block_delta') {
        const delta = d.delta || {};
        if (delta.type === 'text_delta') textOut += delta.text || '';
        else if (delta.type === 'thinking_delta') thinkingOut += delta.thinking || '';
        else if (delta.type === 'input_json_delta' && blocks.has(i)) blocks.get(i).args += delta.partial_json || '';
      }
    } else {
      const delta = d.choices?.[0]?.delta || {};
      if (delta.content) textOut += delta.content;
      if (delta.reasoning_content) thinkingOut += delta.reasoning_content;
      for (const tc of delta.tool_calls || []) {
        const i = tc.index ?? 0;
        if (!blocks.has(i)) blocks.set(i, { id: tc.id, name: tc.function?.name || '', args: '' });
        const b = blocks.get(i);
        if (tc.function?.name) b.name = tc.function.name;
        if (tc.function?.arguments) b.args += tc.function.arguments;
      }
    }
  }
  for (const b of blocks.values()) {
    let args = {}; try { args = b.args ? JSON.parse(b.args) : {}; } catch { /* keep raw */ }
    toolCalls.push({ id: b.id, name: b.name, arguments: args });
  }
  return { events, text: textOut, thinking: thinkingOut, toolCalls };
}
export async function callModel({ body = {}, override, preset, protocol = 'anthropic', viaSpy = true, endpoint } = {}) {
  const base = viaSpy ? LLM_VIA_SPY : LLM_DIRECT;
  const path = endpoint || (protocol === 'openai' ? '/v1/chat/completions' : '/v1/messages');
  const r = await fetch(base + path, { method: 'POST', headers: overrideHeaders(override, preset),
    body: JSON.stringify(body) });
  const raw = await r.text();
  const ct = r.headers.get('content-type') || '';
  if (ct.includes('text/event-stream')) {
    return { status: r.status, ok: r.ok, headers: Object.fromEntries(r.headers),
      raw, ...parseSse(raw, protocol) };
  }
  let data = null; try { data = JSON.parse(raw); } catch { data = raw; }
  let text = '', thinking = '', toolCalls = [];
  if (r.ok && data && typeof data === 'object') {
    if (protocol === 'anthropic') {
      for (const b of data.content || []) {
        if (b.type === 'text') text += b.text || '';
        else if (b.type === 'thinking') thinking += b.thinking || '';
        else if (b.type === 'tool_use') toolCalls.push({ id: b.id, name: b.name, arguments: b.input || {} });
      }
    } else {
      const m = data.choices?.[0]?.message || {};
      text = m.content || ''; thinking = m.reasoning_content || '';
      for (const tc of m.tool_calls || []) {
        let args = {}; try { args = JSON.parse(tc.function?.arguments || '{}'); } catch { /* ignore */ }
        toolCalls.push({ id: tc.id, name: tc.function?.name, arguments: args });
      }
    }
  }
  return { status: r.status, ok: r.ok, headers: Object.fromEntries(r.headers), data, raw, text, thinking, toolCalls };
}
export const callAnthropic = (body, override, preset) => callModel({ body, override, preset, protocol: 'anthropic' });
export const callOpenAI = (body, override, preset) => callModel({ body, override, preset, protocol: 'openai' });

if (import.meta.url === `file://${process.argv[1]?.replace(/\\/g, '/')}`) {
  const s = await snapshot();
  console.log(JSON.stringify({
    console: CONSOLE, llmViaSpy: LLM_VIA_SPY, llmDirect: LLM_DIRECT,
    llmspyOnline: s.llmspy.online, softwareMocked: s.software.mocked,
    activeScenarioId: s.activeScenarioId, seq: s.seq,
  }, null, 2));
}
