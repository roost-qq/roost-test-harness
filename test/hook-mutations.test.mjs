import test from 'node:test';
import assert from 'node:assert/strict';
import { audit } from '../mock-live/v040/evolution/hook-mutations.mjs';

const empty = () => ({
  list: () => ({}),
  clear() {},
  runGroupDecide(input) { return structuredClone(input); },
});
const trace = [{ op: 'clear' }];

test('无效变异不能报已杀，未执行到的变异必须报存活', () => {
  const report = audit(empty, trace, {
    same: ['live-ids', () => ({})],
    wrong: ['input-isolation', () => ({ list: () => ({ 'group/decide': ['ghost'] }) })],
  });
  assert.equal(report.ok, false);
  assert.deepEqual(report.metrics, { killed: 0, survived: 1, invalid: 1 });
});
test('基线异常直接中止，不能把故障算成杀死变异', () => {
  assert.throws(() => audit(() => { throw Error('missing dependency'); }, trace), /missing dependency/);
});
test('同一变异只认预期断言，并保留可重放的短序列', () => {
  const report = audit(empty, [...trace, ...trace], {
    ghost: ['live-ids', () => ({ list: () => ({ 'group/decide': ['ghost'] }) })],
  });
  assert.equal(report.ok, true);
  assert.equal(report.metrics.killed, 1);
  assert.deepEqual(report.cases.ghost.minimal, trace);
});
