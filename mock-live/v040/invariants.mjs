#!/usr/bin/env node
/**
 * 常驻不变量层（I-05 / I-06 / I-07 / I-21 越权负例）：
 * 直接调用 dsh-roost 生产函数 resolvePolicy / expandAllow 做负例验证，
 * 并做试运行总闸、长 id、明文密钥的静态+运行时断言。可被其它套件 import 复用。
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { HARNESS, DSH_ROOT, PLUGINS_ROOT, makeReport, flushReport, check, stage } from './common.mjs';

const OUT = process.env.CHAIN_OUT || process.env.INVARIANTS_OUT || path.join(HARNESS, 'reports', 'invariants.json');
const log = stage('invariants');
const from = (p) => import(pathToFileURL(p).href);
const read = (p) => fs.readFileSync(p, 'utf8');

export async function assertInvariants(report = makeReport('invariants')) {
  const { resolvePolicy, expandAllow, PINNED_KEEP } = await from(path.join(DSH_ROOT, 'src', 'capabilities.js'));
  const pool = ['qq_send', 'qq_mute', 'qq_ban_all', 'memory_search', 'roost_tools',
    'mcp__bili__search', 'mcp__bili__post', 'mcp__demo__echo', 'gallery_show'];
  const groups = { bili: { match: ['mcp__bili__*'] } };

  // I-05 ① deny 必须过滤 expandAllow() 展开后的最终工具名（不被 allowAdd/forceAllow 覆盖）
  const expanded = expandAllow(['group:bili'], pool, groups);
  const store = {
    newTools: 'all',
    groups,
    defaults: {
      owner: { allow: ['*'], deny: [] },
      member: { allow: ['*'], deny: ['mcp__bili__*'] },
    },
    chats: { 'chat-deny-1': { deny: ['qq_mute'], allowAdd: ['group:bili'] } },
  };
  const pol = resolvePolicy({
    pool, bucket: 'member', chatId: 'chat-deny-1', store,
    forceAllow: ['mcp__bili__search', 'qq_mute'], forceDeny: ['qq_ban_all'],
  });
  const leaked = pol.allow.filter(n => /^mcp__bili__/.test(n) || n === 'qq_mute' || n === 'qq_ban_all');
  check(report, 'deny_after_expand_allow', expanded.allow.size > 0 && leaked.length === 0,
    `expanded=${expanded.allow.size}, leaked=${leaked.join(',')}`, log);

  // I-05 ② chatOnly 硬承诺：范围开关/默认档位放宽不得绕过
  const chatOnly = resolvePolicy({
    pool, bucket: 'member', chatId: 'chat-only-1',
    store: { ...store, chats: { 'chat-only-1': { chatOnly: true, allowAdd: ['*'] } } },
    forceAllow: ['qq_mute', 'qq_ban_all'],
  });
  check(report, 'chat_only_hard_promise', chatOnly.ok && !chatOnly.allow.includes('qq_mute') && !chatOnly.allow.includes('qq_ban_all'),
    `allow=${chatOnly.allow.join(',')}`, log);

  // I-05 ②b chatOnly 对主人无效（生产语义：主人是配置者，不能被 chatOnly 收窄）
  const ownerChatOnly = resolvePolicy({
    pool, bucket: 'owner', chatId: 'chat-only-owner',
    store: { ...store, chats: { 'chat-only-owner': { chatOnly: true } } },
  });
  check(report, 'chat_only_owner_exempt', ownerChatOnly.ok && ownerChatOnly.allow.includes('qq_mute'),
    `allow=${ownerChatOnly.allow.join(',')}`, log);

  // I-05 ③ 人格 tools:[] = 全禁（仅 PINNED_KEEP 钉住项保留，属生产设计）
  const personaEmpty = resolvePolicy({ pool, bucket: 'owner', store, personaTools: [] });
  check(report, 'persona_empty_denies_all', personaEmpty.ok && personaEmpty.allow.every(n => PINNED_KEEP.includes(n)),
    `allow=${personaEmpty.allow.join(',')}`, log);

  // I-06 试运行总闸覆盖四条出站路径（含 media.send）
  const paths = {
    awake: ['src/awake.js', /dryRun/],
    channelPost: ['src/channel-post.js', /dryRunOf\(\)/],
    outbound: ['src/outbound-actions.js', /dryRun|试运行/],
    extApi: ['src/ext-api-hooks.js', /dryRun|试运行/],
  };
  const missing = Object.entries(paths)
    .filter(([, [rel, re]]) => !re.test(read(path.join(DSH_ROOT, rel)))).map(([k]) => k);
  const mediaSend = read(path.join(DSH_ROOT, 'src', 'outbound-actions.js'));
  check(report, 'dry_run_master_gate', missing.length === 0 && /media\.send|sendMedia|media_send/.test(mediaSend),
    `missing=${missing.join(',') || 'none'}, mediaSend=${/media\.send|sendMedia|media_send/.test(mediaSend)}`, log);

  // I-07 ① 长 chatId 不截断（覆盖与查表按原样）
  const longId = 'chain-group-' + 'a'.repeat(80);
  const longPol = resolvePolicy({
    pool, bucket: 'member', chatId: longId,
    store: { ...store, chats: { [longId]: { chatOnly: true } } },
  });
  check(report, 'long_chat_id_no_truncation', longPol.ok && !longPol.allow.includes('qq_mute') && !longPol.allow.includes('qq_ban_all'),
    `chatIdLen=${longId.length}`, log);

  // I-07 ② secret 不明文下发（manifest default）
  const idx = JSON.parse(read(path.join(PLUGINS_ROOT, 'index.json')));
  const secretDefault = [];
  for (const p of (idx.plugins || [])) {
    const pj = path.join(PLUGINS_ROOT, p.path, 'plugin.json');
    if (!fs.existsSync(pj)) continue;
    const j = JSON.parse(read(pj));
    for (const [k, v] of Object.entries(j.config || {})) {
      if (v?.secret === true && v.default !== undefined) secretDefault.push(`${p.id}.${k}`);
    }
  }
  check(report, 'secret_no_plaintext_default', secretDefault.length === 0, secretDefault.join(',') || 'clean', log);

  // I-07 ③ 未加载数据禁止保存 / __context 非 async（testkit 契约）
  const testkit = read(path.join(DSH_ROOT, '..', 'bot', 'src', 'plugin', 'testkit.js'));
  check(report, 'testkit_setup_flag', /__setup\s*=\s*true/.test(testkit), 'runCommand/setup guard', log);

  report.ok = report.findings.length === 0;
  return report;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  assertInvariants().then((r) => {
    flushReport(r, OUT);
    console.log(JSON.stringify({ ok: r.ok, findings: r.findings, steps: r.steps.length, report: OUT }, null, 2));
    process.exitCode = r.ok ? 0 : 1;
  }).catch(e => {
    console.error('INVARIANTS ERROR:', e.stack || e.message);
    process.exitCode = 1;
  });
}
