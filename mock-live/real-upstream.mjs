/**
 * 真实小模型旁路（仅 main 类请求，默认关闭）。
 * 由 server.mjs 注入 recordSeen / safeHeaders / uid，避免循环依赖。
 */
export const REAL_BASE = process.env.OLLAMA_BASE_URL || 'http://127.0.0.1:11434';
export const REAL_MODEL = process.env.OLLAMA_MODEL || 'roost-probe';
const SCENARIO_RULE = 'Roost 场景规约：工具名与参数必须严格符合工具 schema；不确定时先调用只读工具核实，不要编造工具结果。';
const APPEND_RULES = process.env.REAL_APPEND_RULES === '1';

const REAL_PATHS = new Set(['/v1/messages', '/v1/messages/stream', '/v1/chat/completions', '/v1/completions']);

export function shouldForwardReal(cfg, pathname, requestKind) {
  return cfg.outputMode === 'real' && REAL_PATHS.has(pathname) && requestKind === 'main';
}

function targetOf(pathname) {
  const protocol = pathname.startsWith('/v1/messages') ? 'anthropic' : 'openai';
  const endpoint = protocol === 'anthropic' ? '/v1/messages' : '/v1/chat/completions';
  return { protocol, url: `${REAL_BASE}${endpoint}` };
}

function systemPartsOf(body) {
  if (Array.isArray(body.system)) return body.system;
  return body.system ? [body.system] : [];
}

function appendRulesAnthropic(body) {
  return { ...body, system: [...systemPartsOf(body), { type: 'text', text: SCENARIO_RULE }] };
}

function systemIndex(msgs) {
  return msgs.findIndex(m => m.role === 'system' || m.role === 'developer');
}

function contentTextOf(content) {
  return typeof content === 'string' ? content : JSON.stringify(content);
}

function appendRulesOpenAI(body) {
  const msgs = [...(body.messages || [])];
  const idx = systemIndex(msgs);
  if (idx >= 0) {
    msgs[idx] = { ...msgs[idx], content: contentTextOf(msgs[idx].content) + '\n' + SCENARIO_RULE };
    return { ...body, messages: msgs };
  }
  msgs.unshift({ role: 'developer', content: SCENARIO_RULE });
  return { ...body, messages: msgs };
}

function applyAnthropic(body) {
  const out = { ...body, model: REAL_MODEL,
    max_tokens: Math.min(Number(body.max_tokens) || 1024, 1024), temperature: 0.1 };
  delete out.thinking;
  return APPEND_RULES ? appendRulesAnthropic(out) : out;
}

function tokenLimitOf(body) {
  return Number(body.max_completion_tokens || body.max_tokens) || 1024;
}

function applyOpenAI(body) {
  const out = { ...body, model: REAL_MODEL,
    max_completion_tokens: Math.min(tokenLimitOf(body), 1024), temperature: 0.1 };
  delete out.reasoning_effort;
  return APPEND_RULES ? appendRulesOpenAI(out) : out;
}

function applyOverrides(body, protocol) {
  return protocol === 'anthropic' ? applyAnthropic(body) : applyOpenAI(body);
}

function anthropicText(j) {
  return (j.content || []).filter(b => b.type === 'text').map(b => b.text || '').join('');
}

function openaiText(j) {
  return String(j.choices?.[0]?.message?.content || '');
}

function parseJsonContent(text, protocol) {
  try {
    const j = JSON.parse(text);
    return protocol === 'anthropic' ? anthropicText(j) : openaiText(j);
  } catch { return null; }
}

function anthropicDelta(j) {
  return j.type === 'content_block_delta' && j.delta?.type === 'text_delta' ? (j.delta.text || '') : '';
}

function openaiDelta(j) {
  const c = j.choices?.[0]?.delta?.content;
  return typeof c === 'string' ? c : '';
}

function parseDataLine(line, protocol) {
  const d = line.slice(5).trim();
  if (d === '[DONE]') return '';
  let j;
  try { j = JSON.parse(d); } catch { return ''; }
  return protocol === 'anthropic' ? anthropicDelta(j) : openaiDelta(j);
}

function parseSseContent(text, protocol) {
  const chunks = [];
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith('data:')) chunks.push(parseDataLine(line, protocol));
  }
  return chunks.join('');
}

function isJsonPayload(text) {
  return text.trimStart().startsWith('{') && !text.includes('\ndata:');
}

export function extractRealText(text, protocol) {
  if (!text) return '';
  return isJsonPayload(text) ? (parseJsonContent(text, protocol) ?? '') : parseSseContent(text, protocol);
}

function sendError(res, status, message) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: { message } }));
}

export async function forwardReal({ req, res, body, rawText, pathname, recordSeen, safeHeaders, uid }) {
  const { protocol, url } = targetOf(pathname);
  const hdrs = safeHeaders(req.headers);
  const outBody = applyOverrides(body, protocol);
  const id = `real_${uid()}`;
  const meta = { id, ts: new Date().toISOString(), protocol, path: pathname,
    model: REAL_MODEL, headers: hdrs, body, rawRequestBytes: rawText.length,
    decision: { kind: 'real', upstream: 'ollama', model: REAL_MODEL } };
  try {
    const up = await fetch(url, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(outBody), signal: AbortSignal.timeout(120000),
    });
    const text = await up.text();
    if (!up.ok) {
      recordSeen({ ...meta, status: up.status,
        decision: { ...meta.decision, kind: 'real_error', error: text.slice(0, 300) } });
      sendError(res, up.status, `real upstream ${up.status}: ${text.slice(0, 300)}`);
      return;
    }
    recordSeen({ ...meta, status: 200, responseText: extractRealText(text, protocol) });
    res.writeHead(200, { 'content-type': up.headers.get('content-type') || 'application/json' });
    res.end(text);
  } catch (e) {
    recordSeen({ ...meta, status: 503, decision: { ...meta.decision, kind: 'real_error', error: e.message } });
    sendError(res, 503, `real upstream unavailable: ${e.message}`);
  }
}
