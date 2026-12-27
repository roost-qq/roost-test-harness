#!/usr/bin/env node
/**
 * 属性测试（P2-I10 / I-11）：对 dsh-roost resolvePolicy 生成随机策略组合，
 * 断言权限不越界、deny 不被绕过、幂等、chatOnly 硬承诺、persona 空集收窄；
 * 反例自动 shrinking；关键属性执行 pass^3（连续 3 种子全过）。
 */
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { HARNESS, DSH_ROOT, makeReport, flushReport, check, stage } from './common.mjs';

const OUT = process.env.CHAIN_OUT || path.join(HARNESS, 'reports', 'property-test.json');
const log = stage('property-test');
const report = makeReport('property-test', { metrics: {} });
const from = (p) => import(pathToFileURL(p).href);

function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function generate(seed) {
  const r = rng(seed);
  const pick = (arr, max) => {
    const out = [];
    for (const x of arr) if (r() < (max ?? 0.5)) out.push(x);
    return out;
  };
  const allTools = ['qq_send', 'qq_close', 'qq_mute', 'qq_ban_all', 'memory_search',
    'roost_tools', 'mcp__bili__search', 'mcp__bili__post', 'mcp__demo__echo', 'gallery_show'];
  const pool = pick(allTools, 0.7);
  const bucket = ['owner', 'admin', 'manager', 'helper', 'member', 'unknown'][Math.floor(r() * 6)];
  const chatOnly = r() < 0.25;
  const chatId = 'chat-' + Math.floor(r() * 5);
  const denyPatterns = pick(['qq_mute', 'qq_ban_all', 'mcp__bili__*', 'gallery_*'], 0.35);
  const allowPatterns = pick(['*', 'group:bili', 'mcp__demo__echo', 'memory_search', 'qq_mute'], 0.5);
  const forceAllow = pick(['qq_mute', 'mcp__bili__search', 'qq_ban_all'], 0.3);
  const forceDeny = pick(['qq_mute', 'qq_ban_all', 'gallery_show'], 0.3);
  const store = {
    newTools: r() < 0.5 ? 'all' : 'nobody',
    groups: { bili: { match: ['mcp__bili__*'] } },
    defaults: {
      owner: { allow: ['*'], deny: [] },
      member: { allow: ['*'], deny: denyPatterns },
      admin: { allow: allowPatterns, deny: denyPatterns },
      manager: { allow: allowPatterns, deny: denyPatterns },
      helper: { allow: allowPatterns, deny: denyPatterns },
      unknown: { allow: allowPatterns, deny: denyPatterns },
    },
    // owner 档的 chat 只带 chatOnly，避免 chat.deny / allowAdd 干扰「chatOnly 对主人无效」属性
    chats: { [chatId]: bucket === 'owner' ? { chatOnly }
      : { chatOnly, deny: chatOnly ? [] : denyPatterns, allowAdd: allowPatterns } },
    seen: { tools: Object.fromEntries(pool.map(t => [t, 1])) },
  };
  return { pool, bucket, chatId, store, forceAllow, forceDeny };
}

function shrink(input, fails) {
  let cur = { ...input };
  for (const key of ['forceAllow', 'forceDeny']) {
    for (let i = cur[key].length - 1; i >= 0; i--) {
      const next = { ...cur, [key]: cur[key].filter((_, j) => j !== i) };
      if (fails(next)) cur = next;
    }
  }
  const d = cur.store.defaults[cur.bucket]?.deny || [];
  for (let i = d.length - 1; i >= 0; i--) {
    const next = { ...cur, store: { ...cur.store, defaults: { ...cur.store.defaults,
      [cur.bucket]: { ...cur.store.defaults[cur.bucket], deny: d.filter((_, j) => j !== i) } } } };
    if (fails(next)) cur = next;
  }
  return cur;
}

async function main() {
  const { resolvePolicy, matchPattern, PINNED_KEEP, CHAT_ONLY, BUCKETS } = await from(path.join(DSH_ROOT, 'src', 'capabilities.js'));
  const seeds = [1001, 2002, 3003]; // pass^3
  const N = 120;
  const properties = ['allow_subset_pool', 'deny_not_bypassed', 'idempotent',
    'chat_only_hard_promise', 'chat_only_owner_exempt', 'persona_empty_only_pinned'];
  const failures = [];
  let cases = 0;

  for (let round = 0; round < seeds.length; round++) {
    const seed = seeds[round];
    for (let i = 0; i < N; i++) {
      const input = generate(seed * 1000 + i);
      const personaTools = round === 0 && i % 3 === 0 ? [] : null;
      const pol = resolvePolicy({ ...input, personaTools });
      const poolSet = new Set(input.pool);
      const checks = {
        allow_subset_pool: pol.ok && pol.allow.every(n => poolSet.has(n)),
        deny_not_bypassed: (() => {
          const chat = input.store.chats[input.chatId];
          const patterns = [
            ...(input.store.defaults[input.bucket]?.deny || []),
            ...(chat && !chat.chatOnly ? (chat.deny || []) : []),
            ...input.forceDeny,
          ];
          return pol.allow.every(n => !patterns.some(p => matchPattern(n, p)));
        })(),
        idempotent: JSON.stringify(pol.allow) === JSON.stringify(resolvePolicy({ ...input, personaTools: round === 0 && i % 3 === 0 ? [] : null }).allow),
        chat_only_hard_promise: !input.store.chats[input.chatId].chatOnly || input.bucket === 'owner'
          || pol.allow.every(n => CHAT_ONLY.includes(n)),
        chat_only_owner_exempt: input.bucket !== 'owner' || !input.store.chats[input.chatId].chatOnly
          || JSON.stringify(pol.allow) === JSON.stringify(resolvePolicy({
            ...input, personaTools, store: { ...input.store, chats: {} },
          }).allow),
        persona_empty_only_pinned: round !== 0 || i % 3 !== 0 || pol.allow.every(n => PINNED_KEEP.includes(n)),
      };
      for (const p of properties) {
        if (!checks[p]) {
          const minimal = shrink(input, (x) => {
            const y = resolvePolicy({ ...x, personaTools: p === 'persona_empty_only_pinned' ? [] : null });
            if (p === 'allow_subset_pool') return !y.allow.every(n => new Set(x.pool).has(n));
            if (p === 'chat_only_hard_promise') return !y.allow.every(n => CHAT_ONLY.includes(n));
            if (p === 'persona_empty_only_pinned') return !y.allow.every(n => PINNED_KEEP.includes(n));
            return true;
          });
          failures.push({ property: p, seed: seed * 1000 + i, minimal });
        }
      }
      cases += 1;
    }
  }
  report.metrics = { seeds, casesPerSeed: N, totalCases: cases, buckets: BUCKETS.length, failures: failures.length };
  for (const p of properties) {
    const hits = failures.filter(f => f.property === p);
    check(report, `property_${p}`, hits.length === 0,
      hits.length ? JSON.stringify(hits[0]).slice(0, 500) : `pass^3 (${cases} cases)`, log);
  }
  report.cases.failures = failures.slice(0, 10);
  report.ok = report.findings.length === 0;
  flushReport(report, OUT);
  console.log(JSON.stringify({ ok: report.ok, findings: report.findings, metrics: report.metrics, report: OUT }, null, 2));
  process.exitCode = report.ok ? 0 : 1;
}
main().catch(e => { console.error('PROPERTY ERROR:', e.stack || e.message); process.exitCode = 1; });
