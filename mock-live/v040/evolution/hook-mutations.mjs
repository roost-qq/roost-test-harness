import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DSH_ROOT, REPORTS, makeReport, flushReport, check } from '../common.mjs';
import { generate, replay, shrink } from './hooks.mjs';

// 只在当前进程适配注册表的调用边界，不修改产品文件。结果要求命中各变异预期的断言。
const mutations = {
  'lost-token': ['stale-disposer', r => ({
    unregister: (name, id) => r.unregister(name, id),
  })],
  'lost-owner': ['owner-cleanup', () => ({ unregisterOwner: () => 0 })],
  'double-dispatch': ['dispatch-once-in-order', r => ({
    runGroupDecide(input, info) {
      r.runGroupDecide(input, info);
      return r.runGroupDecide(input, info);
    },
  })],
  'missing-clear': ['live-ids', () => ({ clear() {} })],
  'alias-input': ['input-isolation', r => ({
    runGroupDecide(input, info) {
      const output = r.runGroupDecide(input, info);
      input.meta.clean = false;
      return output;
    },
  })],
};

function violation(factory, trace) {
  try { replay(factory, trace); return null; }
  catch (error) {
    if (!error.rule) throw error;
    return error;
  }
}

export function audit(factory, trace, operators = mutations) {
  const report = makeReport('hook-mutations', { metrics: { killed: 0, survived: 0, invalid: 0 } });
  replay(factory, trace); // 未变异基线必须先成立
  for (const [name, [expected, wrap]] of Object.entries(operators)) {
    const mutant = () => {
      const real = factory();
      return { ...real, ...wrap(real) };
    };
    const failure = violation(mutant, trace);
    const status = !failure ? 'survived' : failure.rule === expected ? 'killed' : 'invalid';
    const minimal = status === 'killed'
      ? shrink(trace.slice(0, failure.step), seq => violation(mutant, seq)?.rule === expected)
      : [];
    report.cases[name] = { expected, status, actual: failure?.rule ?? null, minimal };
    report.metrics[status]++;
    check(report, name, status === 'killed', status);
  }
  report.ok = report.metrics.killed > 0 && !report.findings.length;
  return report;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const file = process.env.CHAIN_OUT || path.join(REPORTS, 'hook-mutations.json');
  try {
    const { createExtHookRegistry } = await import(pathToFileURL(path.join(DSH_ROOT, 'src/ext-api-hooks.js')));
    const report = audit(createExtHookRegistry, generate(47, 100));
    flushReport(report, file);
    console.log(JSON.stringify(report.metrics));
    process.exitCode = report.ok ? 0 : 1;
  } catch (error) {
    flushReport(makeReport('hook-mutations', { findings: ['baseline-or-execution-error'] }), file);
    console.error(error.message);
    process.exitCode = 2;
  }
}
