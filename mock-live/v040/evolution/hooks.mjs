import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DSH_ROOT, REPORTS, makeReport, flushReport, check } from '../common.mjs';

const event = 'group/decide';

export function generate(seed, count = 100) {
  let state = seed >>> 0;
  function pick(n) {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return Math.floor(state * n / 4294967296);
  }
  return Array.from({ length: count }, () => ({
    op: ['add', 'add', 'replace', 'throw', 'oldOff', 'drop', 'unload', 'invalid', 'clear'][pick(9)],
    id: 'h' + pick(5), owner: 'p' + pick(3),
  }));
}

function expectStep(state, actual, expected, rule) {
  try { assert.deepEqual(actual, expected); }
  catch { throw Object.assign(new Error(rule), { rule, step: state.step, actual, expected }); }
}

function trackHook(state, { op, owner, id }) {
  const { registry, tokens, history, model } = state;
  const key = id + '-' + state.step;
  const token = registry.allocateToken();
  expectStep(state, tokens.has(token), false, 'unique-token');
  tokens.add(token);
  const added = registry.register(event, input => {
    state.invoked.push([key, input.meta.clean]);
    input.meta.clean = false;
    if (op === 'throw') throw new Error('expected hook failure');
    return { last: key };
  }, { owner, id, token });
  expectStep(state, added, { ok: true, id, token }, 'preallocated-token');
  const previous = history.get(id) ?? [];
  previous.push(token);
  history.set(id, previous);
  model.delete(id);
  model.set(id, { owner, key, op });
}

function unloadOwner(state, owner) {
  const { model, registry } = state;
  const owned = [...model.keys()].filter(key => model.get(key).owner === owner);
  for (const key of owned) model.delete(key);
  expectStep(state, registry.unregisterOwner(owner), owned.length, 'owner-cleanup');
}

function invalidHook(state, action) {
  const { registry } = state;
  const { id, owner } = action;
  return expectStep(state, registry.register('invalid/hook', () => {}, { id, owner }).ok, false, 'unknown-event');
}

function staleOff(state, action) {
  const { registry, history } = state;
  const { id } = action;
  const stale = history.get(id)?.at(-2) ?? -1;
  return expectStep(state, registry.unregister(event, id, stale), 0, 'stale-disposer');
}

function dropHook(state, action) {
  const { registry, model } = state;
  const { id } = action;
  return expectStep(state, registry.unregister(event, id), Number(model.delete(id)), 'remove-id');
}

function unloadAction(state, action) {
  return unloadOwner(state, action.owner);
}

function clearHooks(state) {
  state.registry.clear();
  state.model.clear();
}

const OPERATIONS = {
  add: trackHook,
  replace: trackHook,
  throw: trackHook,
  oldOff: staleOff,
  drop: dropHook,
  unload: unloadAction,
  invalid: invalidHook,
  clear: clearHooks,
};

function operate(state, action) {
  const handler = OPERATIONS[action.op];
  if (!handler) throw new Error('Unknown operation: ' + action.op);
  return handler(state, action);
}

function checkDispatch(state) {
  const { registry, model, invoked } = state;
  expectStep(state, registry.list()[event] ?? [], [...model.keys()], 'live-ids');
  const input = { reply: true, meta: { clean: true } };
  invoked.length = 0;
  const output = registry.runGroupDecide(input, {});
  const rows = [...model.values()];
  expectStep(state, invoked, rows.map(row => [row.key, true]), 'dispatch-once-in-order');
  expectStep(state, input.meta.clean, true, 'input-isolation');
  expectStep(state, output.meta.clean, true, 'output-isolation');
  expectStep(state, output.last, rows.filter(row => row.op !== 'throw').at(-1)?.key, 'failure-isolation');
}

// 每一步都和独立的顺序模型比对，保留旧注销句柄，覆盖同 ID 热重载与跨 owner 转移。
export function replay(factory, trace) {
  const state = { registry: factory(), model: new Map(), history: new Map(), invoked: [], tokens: new Set(), step: 0 };
  for (const action of trace) {
    state.step++;
    operate(state, action);
    checkDispatch(state);
  }
  return state.step;
}

// 保留原失败类别，避免缺少依赖、其他断言或异常冒充最小反例。
export function shrink(trace, fails) {
  let result = trace.slice();
  for (let width = Math.max(1, Math.floor(result.length / 2)); width; width = Math.floor(width / 2)) {
    for (let i = 0; i + width <= result.length;) {
      const candidate = result.slice(0, i).concat(result.slice(i + width));
      if (fails(candidate)) result = candidate;
      else i++;
    }
  }
  return result;
}

function isValidSeed(seed) {
  if (!Number.isInteger(seed)) return false;
  if (seed < 0) return false;
  return seed <= 0xffffffff;
}

function validateSeeds(seeds) {
  if (!seeds.length) throw new Error('Expected one or more uint32 seeds');
  if (!seeds.every(isValidSeed)) throw new Error('Expected one or more uint32 seeds');
}

function minimalFailure(factory, trace, error) {
  const head = trace.slice(0, error.step);
  return shrink(head, candidate => {
    try { replay(factory, candidate); return false; }
    catch (again) { return again.rule === error.rule; }
  });
}

function recordSeed(report, factory, seed, count) {
  const trace = generate(seed, count);
  try {
    report.metrics.transitions += replay(factory, trace);
    check(report, 'seed-' + seed, true);
  } catch (error) {
    if (!error.rule) throw error;
    report.cases[seed] = {
      rule: error.rule,
      failingStep: error.step,
      minimal: minimalFailure(factory, trace, error),
    };
    check(report, 'seed-' + seed, false, error.rule);
  }
}

export function measure(factory, seeds, count = 100) {
  validateSeeds(seeds);
  const report = makeReport('hook-state', { metrics: { seeds, count, transitions: 0 } });
  for (const seed of seeds) recordSeed(report, factory, seed, count);
  report.ok = !report.findings.length;
  return report;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const file = process.env.CHAIN_OUT || path.join(REPORTS, 'hook-state.json');
  try {
    const { createExtHookRegistry } = await import(pathToFileURL(path.join(DSH_ROOT, 'src/ext-api-hooks.js')));
    const seeds = process.argv.length > 2 ? process.argv.slice(2).map(Number) : [11, 47, 101, 307, 20261227];
    const report = measure(createExtHookRegistry, seeds);
    flushReport(report, file);
    console.log(JSON.stringify(report.metrics));
    process.exitCode = report.ok ? 0 : 1;
  } catch (error) {
    const report = makeReport('hook-state', { findings: ['setup-or-runtime-error'] });
    flushReport(report, file);
    console.error(error.message);
    process.exitCode = 2;
  }
}
