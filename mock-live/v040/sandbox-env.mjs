#!/usr/bin/env node
/**
 * 三层矩阵的沙箱环境配置器：把用例 env 映射到隔离 DSH dataDir 下的
 * capabilities.json / config.json / personas/*.md，并在结束时逐字节还原。
 *
 * 所有写入都限定在 fixture/v040-matrix-<ts> 沙箱，绝不触碰真实用户数据或四仓源码。
 */
import fs from 'node:fs';
import path from 'node:path';

const clone = (v) => JSON.parse(JSON.stringify(v));

function readJsonIfExists(file) {
  if (!fs.existsSync(file)) return null;
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function writeJsonAtomic(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.matrix-tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
}

/**
 * 记录原始文件快照，按用例配置隔离沙箱。
 * @param {{ dataDir:string, cases:object[], tag:string, owners:string[] }} opts
 */
export function createMatrixEnv({ dataDir, cases, tag, owners = [] }) {
  const capFile = path.join(dataDir, 'capabilities.json');
  const cfgFile = path.join(dataDir, 'config.json');
  const personaDir = path.join(dataDir, 'personas');
  const orig = {
    capabilities: fs.existsSync(capFile) ? fs.readFileSync(capFile, 'utf8') : null,
    config: fs.existsSync(cfgFile) ? fs.readFileSync(cfgFile, 'utf8') : null,
    personas: {},
  };
  const short = tag.slice(-6);
  const chatIds = {};
  const userIds = {};
  const ownerId = owners[0] || 'matrix-owner';
  const memberId = 'matrix-member-' + short;
  let applied = false;

  for (const c of cases) {
    chatIds[c.id] = `mx-${c.env.chatKey}-${short}`;
    userIds[c.id] = c.env.bucket === 'owner' ? ownerId : memberId;
  }

  const DEFAULT_CAP = {
    version: 1,
    newTools: 'owner-only',
    defaults: {
      owner: { allow: ['*'] },
      member: { allow: ['memory_search', 'qq_send', 'qq_retract', 'sticker_pick', 'read_image', 'qq_group_info', 'qq_who', 'qq_search'] },
      unknown: { allow: ['qq_send', 'qq_retract', 'sticker_pick', 'read_image', 'qq_group_info', 'qq_who', 'qq_search'] },
    },
    groups: {},
    chats: {},
  };

  function chatEntry(e) {
    return {
      ...(e.chatOnly ? { chatOnly: true } : {}),
      ...(e.deny?.length ? { deny: [...e.deny] } : {}),
      ...(e.allowAdd?.length ? { allowAdd: [...e.allowAdd] } : {}),
    };
  }

  function writeCapabilities() {
    const cap = clone(readJsonIfExists(capFile) || DEFAULT_CAP);
    cap.chats = cap.chats || {};
    for (const c of cases) cap.chats[chatIds[c.id]] = chatEntry(c.env);
    writeJsonAtomic(capFile, cap);
  }

  function writeConfig(dryRun) {
    const cfg = clone(readJsonIfExists(cfgFile) || {});
    cfg.dryRun = Boolean(dryRun);
    cfg.persona = clone(cfg.persona || {});
    cfg.persona.byChat = clone(cfg.persona.byChat || {});
    for (const c of cases) {
      if (c.env.personaFile) cfg.persona.byChat[chatIds[c.id]] = path.basename(c.env.personaFile, '.md');
    }
    writeJsonAtomic(cfgFile, cfg);
  }

  function writePersonas() {
    fs.mkdirSync(personaDir, { recursive: true });
    const names = new Set(cases.map(c => c.env.personaFile).filter(Boolean));
    for (const name of names) {
      const f = path.join(personaDir, name);
      if (!orig.personas[name]) orig.personas[name] = fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : null;
      fs.writeFileSync(f, '---\nid: ' + path.basename(name, '.md')
        + '\nlabel: 矩阵无工具人格\ntools: []\n---\n\n你是一个只用于权限矩阵验证的人格，不允许使用任何工具。\n', 'utf8');
    }
  }

  function apply({ dryRun = false } = {}) {
    writeCapabilities();
    writeConfig(dryRun);
    writePersonas();
    applied = true;
  }

  /** 切换全局 dryRun（每个用例前后调用；未 change 时不写盘，避免无谓 mtime 抖动） */
  function setDryRun(flag) {
    const cfg = clone(readJsonIfExists(cfgFile) || {});
    if (Boolean(cfg.dryRun) === Boolean(flag)) return;
    cfg.dryRun = Boolean(flag);
    writeJsonAtomic(cfgFile, cfg);
  }

  function restore() {
    if (!applied) return;
    if (orig.capabilities === null) { try { fs.unlinkSync(capFile); } catch {} }
    else fs.writeFileSync(capFile, orig.capabilities, 'utf8');
    if (orig.config === null) { try { fs.unlinkSync(cfgFile); } catch {} }
    else fs.writeFileSync(cfgFile, orig.config, 'utf8');
    for (const [name, txt] of Object.entries(orig.personas)) {
      const f = path.join(personaDir, name);
      if (txt === null) { try { fs.unlinkSync(f); } catch {} }
      else fs.writeFileSync(f, txt, 'utf8');
    }
    applied = false;
  }

  return { apply, setDryRun, restore, chatIds, userIds, ownerId, memberId, capFile, cfgFile };
}
