#!/usr/bin/env node
/**
 * 字段级故障注入验收（P2-I08）：
 * 5 类故障 × 2 协议 × 2 传输形态，含触发验证（未生效故障不计入分母）。
 */
import { HARNESS, makeReport, flushReport, check, stage } from './common.mjs';
import * as agent from '../agent-client.mjs';

const OUT = process.env.CHAIN_OUT || process.env.FAULT_OUT || `${HARNESS}/reports/fault-injection.json`;
const log = stage('fault-injection');
const report = makeReport('fault-injection', { cases: {} });
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function callOnce(protocol, stream, tag, override) {
  const since = (await agent.snapshot()).seq;
  const body = protocol === 'anthropic'
    ? { model: 'roost-test-model', max_tokens: 256, stream, messages: [{ role: 'user', content: tag }] }
    : { model: 'roost-test-model', stream, messages: [{ role: 'user', content: tag }] };
  const res = protocol === 'anthropic'
    ? await agent.callAnthropic(body, override)
    : await agent.callOpenAI(body, override);
  const hit = await agent.waitFor({ since, match: tag, timeout: 5000 });
  const fault = hit?.full?.decision?.fault || null;
  return { res, hit, fault };
}

async function main() {
  try {
    const snap = await agent.snapshot();
    if (!snap.llmspy.online) throw new Error('mock-live not online');
    const runId = Date.now().toString(36);
    const modes = ['schema_drift', 'content_truncate', 'content_garble', 'finish_length'];
    for (const mode of modes) {
      for (const protocol of ['anthropic', 'openai']) {
        for (const stream of [false, true]) {
          const tag = `FAULT-${mode}-${protocol}-${stream ? 's' : 'n'}-${runId}`;
          const override = {
            outputMode: mode === 'schema_drift' ? 'tool' : 'text',
            useCustom: true, customText: tag + '-FULL-RESPONSE-TEXT',
            thinkingMs: 0, thinkingText: '', chunkDelayMs: 0,
            faultMode: mode, faultProbability: 1, faultTruncateTo: 4,
          };
          const { res, fault } = await callOnce(protocol, stream, tag, override);
          let effect = false;
          // 非法 JSON 片段经 JSON.stringify 转义后为 "{\"broken\":"，故以 broken 标记 + 工具调用存在为据
          if (mode === 'schema_drift') effect = fault?.triggered === true && res.toolCalls?.length > 0 && String(res.raw).includes('broken');
          else if (mode === 'content_truncate') effect = fault?.triggered === true && res.text.length === 4;
          else if (mode === 'content_garble') effect = fault?.triggered === true && res.text.includes('\uFFFD');
          else if (mode === 'finish_length') {
            const fr = stream
              ? (protocol === 'anthropic' ? /"stop_reason":"max_tokens"/ : /"finish_reason":"length"/)
              : (protocol === 'anthropic' ? res.data?.stop_reason === 'max_tokens' : res.data?.choices?.[0]?.finish_reason === 'length');
            effect = fault?.triggered === true && (stream ? fr.test(res.raw) : fr);
          }
          check(report, `fault_${mode}_${protocol}_${stream ? 'stream' : 'json'}`, effect,
            `triggered=${fault?.triggered}, textLen=${res.text?.length}`, log);
        }
      }
    }

    // 触发验证：文本轮要求 schema_drift 不得假报触发
    const tagNoTool = `FAULT-NOTOOL-${runId}`;
    const noTool = await callOnce('openai', false, tagNoTool, {
      outputMode: 'text', useCustom: true, customText: tagNoTool + '-OK', thinkingMs: 0,
      faultMode: 'schema_drift', faultProbability: 1,
    });
    check(report, 'fault_trigger_validation', noTool.fault?.triggered === false && noTool.res.text.includes('-OK'),
      `triggered=${noTool.fault?.triggered}, reason=${noTool.fault?.reason}`, log);

    // 间歇概率 + 触发验证：只对真正触发的请求判异常
    let triggered = 0, fired = 0;
    for (let i = 0; i < 20; i++) {
      const tag = `FAULT-INTERMITTENT-${i}-${runId}`;
      const { res, fault } = await callOnce('openai', false, tag, {
        outputMode: 'text', useCustom: true, customText: tag + '-FULL-TEXT', thinkingMs: 0,
        faultMode: 'intermittent', faultProbability: 0.5, faultTruncateTo: 4,
      });
      if (fault?.triggered) {
        triggered += 1;
        if (fault.mode === 'content_truncate' && res.text.length === 4) fired += 1;
        else if (fault.mode === 'content_garble' && res.text.includes('\uFFFD')) fired += 1;
        else if (fault.mode === 'finish_length' && res.data?.choices?.[0]?.finish_reason === 'length') fired += 1;
        // schema_drift 在文本轮由 applyFaults 标 triggered=false，不会进入此分支
      }
    }
    check(report, 'fault_intermittent_triggered', triggered > 0 && triggered < 20 && fired === triggered,
      `triggered=${triggered}/20, effective=${fired}`, log);
    await agent.activateScenario(null).catch(() => {});
    report.ok = report.findings.length === 0;
    flushReport(report, OUT);
    console.log(JSON.stringify({ ok: report.ok, findings: report.findings, steps: report.steps.length, report: OUT }, null, 2));
    process.exitCode = report.ok ? 0 : 1;
  } catch (e) {
    report.findings.push('exception: ' + e.message);
    flushReport(report, OUT);
    console.error('FAULT-INJECTION ERROR:', e.stack || e.message);
    process.exitCode = 1;
  }
}
main().then(() => process.exit(process.exitCode || 0));
