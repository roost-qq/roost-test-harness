#!/usr/bin/env node
/** agent 控制层回归自检：per-request 覆盖 / scenario 规则 / 队列 / 等待与事件 / 双协议 */
import {
  snapshot, setConfig, applyPreset, saveScenario, activateScenario, resetScenario,
  deleteScenario, pushQueue, waitFor, streamEvents, callAnthropic, callOpenAI,
  getDetail, getSeen, resetScenario as clearScenario,
} from './agent-client.mjs';

const assert = (cond, msg) => { if (!cond) throw new Error('ASSERT: ' + msg); };
const BASE = { model: 'roost-test-model', max_tokens: 512, stream: false };

const s0 = await snapshot();
assert(s0.ok && s0.llmspy.online, 'service/llmspy online');
assert(Array.isArray(s0.scenarios), 'scenarios present');

// 1) per-request 覆盖：并发不串、全局不变
const before = JSON.stringify(s0.active);
const [a, b] = await Promise.all([
  callAnthropic({ ...BASE, messages: [{ role: 'user', content: 'A' }] },
    { text: 'OVERRIDE-A', thinkingMs: 0, thinkingText: '' }),
  callOpenAI({ model: 'roost-test-model', stream: false, messages: [{ role: 'user', content: 'B' }] },
    { text: 'OVERRIDE-B', thinkingMs: 0, thinkingText: '' }),
]);
assert(a.text === 'OVERRIDE-A', `A got ${a.text}`);
assert(b.text === 'OVERRIDE-B', `B got ${b.text}`);
assert(JSON.stringify((await snapshot()).active) === before, 'global config untouched');
console.log('PASS 1 per-request override + concurrent isolation');

// 2) events + waitFor
const ev = [];
const ac = new AbortController();
const evPromise = streamEvents((name, data) => ev.push({ name, data }), ac.signal);
const at = (await snapshot()).seq;
await callAnthropic({ ...BASE, messages: [{ role: 'user', content: '禁言 20002 触发等待' }] },
  { text: 'WAIT-MARKER', thinkingMs: 0, thinkingText: '' }, 'fast');
const hit = await waitFor({ since: at, match: 'WAIT-MARKER', timeout: 5000 });
assert(hit.ok && hit.full.body.messages.some(m => JSON.stringify(m).includes('禁言 20002')), 'waitFor hit');
assert(hit.full.resolution?.overrideKeys?.includes('header'), 'resolution recorded');
assert((await getDetail(hit.full.id)).id === hit.full.id, 'getDetail works');
ac.abort(); await evPromise.catch(() => {});
assert(ev.some(e => e.name === 'seen'), 'SSE seen event');
console.log('PASS 2 events + waitFor + evidence detail');

// 3) scenario 规则（turn / match / tool → then）
await applyPreset('default');
await saveScenario({ id: 'smoke-sc', name: 'smoke', activate: true, rules: [
  { when: { match: '禁言' }, then: { outputMode: 'tool', thinkingMs: 0, thinkingText: '',
    toolSteps: [{ tool: 'qq_mute', arguments: { target: '20002', duration: 600 } }] } },
  { when: { turn: 2, match: '查询' }, then: { text: 'SCENARIO-QUERY', thinkingMs: 0, thinkingText: '' } },
] });
const r1 = await callAnthropic({ ...BASE, tools: [{ name: 'qq_mute', input_schema: { type: 'object' } }],
  messages: [{ role: 'user', content: '禁言 20002' }] });
assert(r1.toolCalls.length === 1 && r1.toolCalls[0].name === 'qq_mute', 'rule 1 tool_use');
const atSc = (await snapshot()).seq;
const r2 = await callAnthropic({ ...BASE, messages: [{ role: 'user', content: '查询状态' }] });
assert(r2.text === 'SCENARIO-QUERY', `rule 2 got ${r2.text}`);
const d2 = await waitFor({ since: atSc, match: 'SCENARIO-QUERY', scenario: 'smoke-sc', timeout: 3000 });
assert(d2.ok && d2.full.resolution?.scenario?.ruleIndex === 1, 'ruleIndex recorded');
console.log('PASS 3 scenario rules (match + turn)');

// 4) 一次性队列 FIFO
await pushQueue([
  { text: 'QUEUE-1', thinkingMs: 0, thinkingText: '' },
  { text: 'QUEUE-2', thinkingMs: 0, thinkingText: '' },
]);
const q1 = await callAnthropic({ ...BASE, messages: [{ role: 'user', content: 'q1' }] });
const q2 = await callAnthropic({ ...BASE, messages: [{ role: 'user', content: 'q2' }] });
const q3 = await callAnthropic({ ...BASE, messages: [{ role: 'user', content: 'q3' }] },
  { text: 'AFTER-QUEUE', thinkingMs: 0, thinkingText: '' });
assert(q1.text === 'QUEUE-1' && q2.text === 'QUEUE-2', 'queue FIFO');
assert(q3.text === 'AFTER-QUEUE', 'queue exhausted');
console.log('PASS 4 one-shot queue FIFO');

await activateScenario(null);
await deleteScenario('smoke-sc');
await applyPreset('default');
const final = await snapshot();
console.log(JSON.stringify({ ok: true, seenCount: final.seenCount, seq: final.seq,
  activeScenarioId: final.activeScenarioId }, null, 2));
