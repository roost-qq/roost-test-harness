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

// 每一步都和独立的顺序模型比对；保留旧注销句柄，覆盖同 ID 热重载与跨 owner 转移。
export function replay(factory, trace) {
  const registry = factory();
  const model = new Map();
  const history = new Map();
  const invoked = [];
  const tokens = new Set();
  let step = 0;
  function same(actual, expected, rule) {
    try { assert.deepEqual(actual, expected); }
    catch { throw Object.assign(new Error(rule), { rule, step, actual, expected }); }
  }
  for (const { op, owner, id } of trace) {
    step++;
    if (['add', 'replace', 'throw'].includes(op)) {
      const key = id + '-' + step;
      const token = registry.allocateToken();
      same(tokens.has(token), false, 'unique-token');
      tokens.add(token);
      const added = registry.register(event, input => {
        invoked.push([key, input.meta.clean]);
        input.meta.clean = false;
        if (op === 'throw') throw new Error('expected hook failure');
        return { last: key };
      }, { owner, id, token });
      same(added, { ok: true, id, token }, 'preallocated-token');
      const previous = history.get(id) ?? [];
      previous.push(token);
      history.set(id, previous);
      model.delete(id);
      model.set(id, { owner, key, op });
    } else if (op === 'oldOff') {
      const stale = history.get(id)?.at(-2) ?? -1;
      same(registry.unregister(event, id, stale), 0, 'stale-disposer');
    } else if (op === 'drop') {
      same(registry.unregister(event, id), Number(model.delete(id)), 'remove-id');
    } else if (op === 'unload') {
      let removed = 0;
      for (const [key, row] of model) if (row.owner === owner) {
        model.delete(key);
        removed++;
      }
      same(registry.unregisterOwner(owner), removed, 'owner-cleanup');
    } else if (op === 'invalid') {
      same(registry.register('invalid/hook', () => {}, { id, owner }).ok, false, 'unknown-event');
    } else if (op === 'clear') {
      registry.clear();
      model.clear();
    } else {
      throw new Error('Unknown operation: ' + op);
    }
    same(registry.list()[event] ?? [], [...model.keys()], 'live-ids');
    const input = { reply: true, meta: { clean: true } };
    invoked.length = 0;
    const output = registry.runGroupDecide(input, {});
    const rows = [...model.values()];
    same(invoked, rows.map(row => [row.key, true]), 'dispatch-once-in-order');
    same(input.meta.clean, true, 'input-isolation');
    same(output.meta.clean, true, 'output-isolation');
    same(output.last, rows.filter(row => row.op !== 'throw').at(-1)?.key, 'failure-isolation');
  }
  return step;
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

export function measure(factory, seeds, count = 100) {
  if (!seeds.length || seeds.some(s => !Number.isInteger(s) || s < 0 || s > 0xffffffff)) {
    throw new Error('Expected one or more uint32 seeds');
  }
  const report = makeReport('hook-state', { metrics: { seeds, count, transitions: 0 } });
  for (const seed of seeds) {
    const trace = generate(seed, count);
    try {
      report.metrics.transitions += replay(factory, trace);
      check(report, 'seed-' + seed, true);
    } catch (e) {
      if (!e.rule) throw e;
      const minimal = shrink(trace.slice(0, e.step), candidate => {
        try { replay(factory, candidate); return false; }
        catch (again) { return again.rule === e.rule; }
      });
      report.cases[seed] = { rule: e.rule, failingStep: e.step, minimal };
      check(report, 'seed-' + seed, false, e.rule);
    }
  }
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
