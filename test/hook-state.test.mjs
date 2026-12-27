import test from 'node:test';
import assert from 'node:assert/strict';
import { generate, replay, shrink } from '../mock-live/v040/evolution/hooks.mjs';

test('固定种子可重放，且换种子换序列', () => {
  assert.deepEqual(generate(11), generate(11));
  assert.notDeepEqual(generate(11), generate(12));
});
test('收缩只保留触发指定故障所需的序列', () => {
  const trace = generate(47);
  const fault = rows => rows.some((a, i) => a.op === 'add' && rows.slice(i+1).some(b => b.id === a.id && b.op === 'drop'));
  const minimal = shrink(trace, fault);
  assert.equal(minimal.length, 2);
  assert.equal(fault(minimal), true);
});
test('注册表异常向外传播，不作为通过证据', () => {
  assert.throws(() => replay(() => { throw Error('fixture unavailable'); }, generate(1)), /fixture unavailable/);
});
