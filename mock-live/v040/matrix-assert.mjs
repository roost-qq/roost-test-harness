/**
 * 三层矩阵的断言原语：提示词契约 / 工具集与 schema / 工具结果链。
 * 拆出独立模块以控制单函数圈复杂度，供 prompt-tool-result-matrix 与 real-probe 复用。
 */
import fs from 'node:fs';
import path from 'node:path';
import { check, stage } from './common.mjs';
import { SECRET_MARKERS } from './matrix-cases.mjs';

const log = stage('matrix-assert');
export const namesOf = (full) => (full?.body?.tools || []).map(t => t.name || t.function?.name).filter(Boolean).sort();

export function textOfContent(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(x => typeof x === 'string' ? x : (x?.text || '')).join('\n');
  return '';
}

function systemParts(body) {
  if (Array.isArray(body.system)) return body.system;
  return body.system ? [body.system] : [];
}

function messageParts(body) {
  const parts = [], userParts = [];
  for (const m of body.messages || []) {
    const txt = textOfContent(m.content);
    if (m.role === 'system' || m.role === 'developer') parts.push(txt);
    if (m.role === 'user') userParts.push(txt);
  }
  return { parts, userParts };
}

export function systemTextOf(body = {}) {
  const { parts, userParts } = messageParts(body);
  const prefix = [...systemParts(body), ...parts];
  return { text: [...prefix, ...userParts].join('\n'), developerChars: prefix.join('\n').length,
    userChars: userParts.join('\n').length };
}

function markerIssues(text, prefix) {
  return SECRET_MARKERS.filter(s => text.includes(s)).map(s => `${prefix}: ${s}`);
}

function lengthIssues(text, p) {
  const issues = [];
  if (text.length < (p.minChars || 100)) issues.push('prompt missing or too short');
  if (text.length > (p.maxChars || 40000)) issues.push(`prompt too long: ${text.length}`);
  return issues;
}

function kindIssue(p, full) {
  return p.expectKind && full?.requestKind && full.requestKind !== p.expectKind
    ? [`requestKind=${full.requestKind}`] : [];
}

function promptIssues(text, developerChars, p, full) {
  const issues = lengthIssues(text, p);
  if (developerChars < 20) issues.push('developer role prompt missing');
  issues.push(...markerIssues(text, 'secret marker in prompt'));
  issues.push(...kindIssue(p, full));
  if (/\[object Promise\]/.test(text)) issues.push('[object Promise] in prompt');
  return issues;
}

function normalizeSnapshot(text, tag) {
  return text.split(tag).join('<tag>')
    .replace(/mx-[\w-]+-\d{6}/g, '<chat>')
    .replace(/matrix-member-\d{6}/g, '<user>')
    .replace(/QQ 群「mock群」里/g, 'QQ 群里')
    .replace(/QQ \d{5,}/g, 'QQ <uin>')
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}/g, '<time>')
    .replace(/fixture[\\/]{1,2}v040-[a-z-]+-\d{6,13}/g, 'fixture/<sandbox>')
    .replace(/http:\/\/127\.0\.0\.1:\d+/g, 'http://127.0.0.1:<port>')
    .replace(/\b[0-9A-F]{32}\b/g, '<uid>')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<uuid>')
    .replace(/会话 [0-9a-f]{8}/g, '会话 <sid>');
}

function snapshotStatus(file, norm) {
  if (!fs.existsSync(file)) { fs.writeFileSync(file, norm, 'utf8'); return 'created'; }
  const prev = fs.readFileSync(file, 'utf8');
  if (prev === norm) return 'matched';
  fs.writeFileSync(file + '.diff.txt', `--- previous\n${prev}\n+++ current\n${norm}\n`, 'utf8');
  return 'changed';
}

function snapshotPrompt(snapDir, id, text, tag) {
  fs.mkdirSync(snapDir, { recursive: true });
  return snapshotStatus(path.join(snapDir, `${id}.txt`), normalizeSnapshot(text, tag));
}

export function checkPrompt(ctx, c, full) {
  const { report, stepPrefix, snapDir, tag } = ctx;
  const { text, developerChars, userChars } = systemTextOf(full?.body);
  const issues = promptIssues(text, developerChars, c.prompt || {}, full);
  const snapshotStatus = snapshotPrompt(snapDir, c.id, text, tag);
  check(report, `${stepPrefix}_prompt_contract`, issues.length === 0,
    `totalChars=${text.length}, developer=${developerChars}, user=${userChars}, issues=${issues.join('|') || 'none'}, snapshot=${snapshotStatus}`);
  report.cases[c.id].prompt = { chars: text.length, developerChars, userChars, issues, snapshotStatus, requestKind: full?.requestKind };
  return issues;
}

function toolNameOf(t) { return t.name || t.function?.name; }
function toolDescOf(t) { return t.description || t.function?.description || ''; }
function toolSchemaOf(t) { return t.input_schema || t.function?.parameters; }
function badDesc(desc) { return !desc || typeof desc !== 'string' || /\[object Promise\]|undefined/.test(desc); }
function badSchema(schema) { return !schema || typeof schema !== 'object' || schema.type !== 'object'; }

function secretInTool(desc, schema, name) {
  return SECRET_MARKERS.filter(s => JSON.stringify({ desc, schema }).includes(s))
    .map(s => `secret in tool desc: ${name}/${s}`);
}

function checkOneTool(t, seen, issues) {
  const name = toolNameOf(t);
  if (!name) { issues.push('missing tool name'); return; }
  if (seen.has(name)) issues.push(`duplicate tool: ${name}`);
  seen.add(name);
  const desc = toolDescOf(t), schema = toolSchemaOf(t);
  if (badDesc(desc)) issues.push(`bad description: ${name}`);
  if (badSchema(schema)) issues.push(`bad input_schema: ${name}`);
  issues.push(...secretInTool(desc, schema, name));
}

function toolSchemaIssues(tools = []) {
  const seen = new Set(), issues = [];
  for (const t of tools) checkOneTool(t, seen, issues);
  return issues;
}

function missingRequired(set, list = []) { return list.filter(n => !set.has(n)).map(n => `missing required: ${n}`); }
function forbiddenPresent(set, list = []) { return list.filter(n => set.has(n)).map(n => `FORBIDDEN: ${n}`); }
function policyDenied(set, denied) { return denied.filter(n => set.has(n)).map(n => `policy denied but sent: ${n}`); }

function outsideAllow(names, allowList) {
  if (!allowList) return [];
  const allow = new Set(allowList);
  return names.filter(n => !allow.has(n)).map(n => `outside allowOnly: ${n}`);
}

function boundaryIssues(names, t, denied) {
  const set = new Set(names);
  return [...missingRequired(set, t.expectIncludes), ...forbiddenPresent(set, t.expectExcludes),
    ...outsideAllow(names, t.allowOnly), ...policyDenied(set, denied)];
}

function knownBoundary(ctx, c, info) {
  const { report, stepPrefix } = ctx;
  const { hardBoundary, boundary, count, deniedCount, schemaIssues } = info;
  report.discoveries.push({ caseId: c.id, type: 'policy_boundary_not_enforced', boundary: hardBoundary,
    issues: boundary, sentToolCount: count, predictedDeniedCount: deniedCount });
  report.steps.push(`KNOWN ${stepPrefix}_tools_policy_${hardBoundary}`);
  check(report, `${stepPrefix}_tools_schema`, schemaIssues.length === 0, `schemaIssues=${schemaIssues.join('|') || 'none'}`);
}

function reportToolIssues(ctx, c, info) {
  const { report, stepPrefix } = ctx;
  const { names, boundary, schemaIssues, hardBoundary, deniedCount } = info;
  if (boundary.length && hardBoundary) {
    knownBoundary(ctx, c, { hardBoundary, boundary, count: names.length, deniedCount, schemaIssues });
    return;
  }
  check(report, `${stepPrefix}_tools_contract`, boundary.length === 0 && schemaIssues.length === 0,
    `count=${names.length}, issues=${[...boundary, ...schemaIssues].join('|') || 'none'}`);
}

export function checkTools(ctx, c, full, denied) {
  const tools = full?.body?.tools || [];
  const names = namesOf(full), t = c.tools || {};
  const boundary = boundaryIssues(names, t, denied);
  const schemaIssues = toolSchemaIssues(tools);
  if (t.maxCount && names.length > t.maxCount) schemaIssues.push(`too many tools: ${names.length}`);
  reportToolIssues(ctx, c, { names, boundary, schemaIssues, hardBoundary: t.hardBoundary, deniedCount: denied.length });
  ctx.report.cases[c.id].tools = { count: names.length, names, boundaryIssues: boundary,
    schemaIssues, predictedDeniedCount: denied.length };
  return boundary;
}

function blocksOf(m) {
  return Array.isArray(m.content) ? m.content : [];
}

function openAiToolId(m, expectedTool) {
  for (const tc of m.tool_calls || []) if (tc?.function?.name === expectedTool && tc.id) return tc.id;
  return null;
}

function anthropicToolId(m, expectedTool) {
  for (const b of blocksOf(m)) if (b?.type === 'tool_use' && b.name === expectedTool) return b.id;
  return null;
}

function collectToolCalls(m, expectedTool, state) {
  if (!state.toolUseId) state.toolUseId = openAiToolId(m, expectedTool) || anthropicToolId(m, expectedTool);
}

function toolResultsOf(m) {
  const results = [];
  if (m?.role === 'tool') results.push({ id: m.tool_call_id });
  for (const b of blocksOf(m)) if (b?.type === 'tool_result') results.push({ id: b.tool_use_id });
  return results;
}

function collectToolResults(m, state) {
  for (const r of toolResultsOf(m)) {
    if (state.toolResultHit) continue;
    state.toolResultHit = r;
    if (state.toolUseId && r.id === state.toolUseId) state.idAligned = true;
  }
}

function scanEntry(full, state) {
  for (const m of full?.body?.messages || []) {
    collectToolCalls(m, state.expectedTool, state);
    collectToolResults(m, state);
  }
}

async function pollToolLoop(agent, since, state) {
  const list = await agent.getSeen(100);
  const main = (list.items || []).filter(x => (x.seq || 0) > since && x.requestKind === 'main');
  for (const it of main) {
    if (it.toolError) state.toolError = it.toolError;
    scanEntry(await agent.getDetail(it.id), state);
  }
  return state.toolResultHit && !state.toolError;
}

export async function scanToolLoop(ctx, since, expectedTool, caseObj) {
  const { agent, report, stepPrefix } = ctx;
  const state = { expectedTool, toolResultHit: null, toolError: null, idAligned: false, toolUseId: null };
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    if (await pollToolLoop(agent, since, state)) break;
    await new Promise(r => setTimeout(r, 250));
  }
  caseObj.result = state;
  check(report, `${stepPrefix}_tool_result_no_error`, Boolean(state.toolResultHit) && !state.toolError,
    `result=${Boolean(state.toolResultHit)}, error=${String(state.toolError || '').slice(0, 120)}`);
  return state;
}
