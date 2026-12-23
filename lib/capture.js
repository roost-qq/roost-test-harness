import fs from 'node:fs';
import path from 'node:path';
import { DSH_HOME, localFetch } from './paths.js';
import { requests } from './llmspy.js';

function safeReadJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) { return { available: false, reason: e.code || e.message }; }
}

function findFiles(root, name, maxDepth = 5) {
  const out = [];
  if (!root || !fs.existsSync(root)) return out;
  function walk(dir, depth) {
    if (depth > maxDepth) return;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p, depth + 1);
      else if (e.name === name) out.push(p);
    }
  }
  walk(root, 0);
  return out;
}

/** 按 runId + chatId + 起止时间关联五源，生成可分析的 capture.json。 */
export async function collectCapture({ runDir, runId, scenarioId, chatId, start, end, fixtureHome, fixturePanelUrl }) {
  const project = `roost-test-${scenarioId}`;
  const sources = [];

  sources.push({
    source: 'llmspy',
    available: true,
    project,
    records: await requests({ project, since: new Date(start - 2000).toISOString(), limit: 500 }),
  });

  let panelLogs = { available: false, reason: 'fixture panel not running' };
  if (fixturePanelUrl) {
    try {
      const res = await localFetch(`${fixturePanelUrl}/v1/logs`, { signal: AbortSignal.timeout(2500) });
      panelLogs = res.ok ? { available: true, data: await res.json() } : { available: false, reason: `HTTP ${res.status}` };
    } catch (e) { panelLogs = { available: false, reason: e.message }; }
  }
  sources.push({ source: 'panel-logs', ...panelLogs });

  const reviewLog = path.join(fixtureHome || DSH_HOME, 'dsh-roost', 'review-log.json');
  sources.push({
    source: 'review-log',
    path: reviewLog,
    ...(fs.existsSync(reviewLog) ? { available: true, data: safeReadJson(reviewLog) } : { available: false, reason: 'not found' }),
  });

  const homeRoot = fixtureHome || DSH_HOME;
  const eventsDbs = findFiles(path.join(homeRoot, 'dsh-roost'), 'events.db');
  sources.push({
    source: 'events-db',
    paths: eventsDbs,
    available: eventsDbs.length > 0,
    reason: eventsDbs.length ? undefined : 'not found',
  });

  const sessions = findFiles(homeRoot, 'session.v4.jsonl.zstd')
    .filter(p => !chatId || p.includes(chatId) || chatId.includes(path.basename(path.dirname(p))));
  sources.push({
    source: 'session-v4-zstd',
    paths: sessions,
    available: sessions.length > 0,
    reason: sessions.length ? undefined : 'no matching session',
    note: '需要 zstd 解压工具链；仅解压会话文件才能看到「模型请求根本没发出去」类问题',
  });

  const capture = {
    schemaVersion: 1,
    runId,
    scenario: scenarioId,
    chatId: chatId || null,
    start: new Date(start).toISOString(),
    end: new Date(end).toISOString(),
    correlation: { runId, chatId, order: 'timestamp is auxiliary only' },
    sources,
  };
  const file = path.join(runDir, 'capture.json');
  fs.writeFileSync(file, JSON.stringify(capture, null, 2), 'utf8');
  return capture;
}
