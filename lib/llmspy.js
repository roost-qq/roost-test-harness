import { LLMSPY_BASE, localFetch } from './paths.js';

export async function ping() {
  try {
    const res = await localFetch(`${LLMSPY_BASE}/ping`, { signal: AbortSignal.timeout(1500) });
    return res.ok ? await res.json() : null;
  } catch { return null; }
}

export async function upstreams() {
  const res = await localFetch(`${LLMSPY_BASE}/api/upstreams`);
  return res.ok ? await res.json() : [];
}

export async function requests({ project, since, limit = 200, wait, full = false } = {}) {
  const q = new URLSearchParams();
  if (project) q.set('project', project);
  if (since) q.set('since', since);
  if (limit) q.set('limit', String(limit));
  if (full) q.set('full', '1');
  if (wait) q.set('wait', String(wait));
  const res = await localFetch(`${LLMSPY_BASE}/api/requests?${q}`);
  if (!res.ok) throw new Error(`llmspy /api/requests ${res.status}: ${await res.text()}`);
  return await res.json();
}

export async function requestDetail(id, wait) {
  const q = wait ? `?wait=${Number(wait)}` : '';
  const res = await localFetch(`${LLMSPY_BASE}/api/requests/${encodeURIComponent(id)}${q}`);
  if (!res.ok) throw new Error(`llmspy request ${id}: ${res.status}`);
  return await res.json();
}

export async function conversation(id) {
  const res = await localFetch(`${LLMSPY_BASE}/api/requests/${encodeURIComponent(id)}/conversation`);
  return res.ok ? await res.text() : '';
}

export async function exportCapture({ project, since } = {}) {
  const q = new URLSearchParams();
  if (project) q.set('project', project);
  if (since) q.set('since', since);
  const res = await localFetch(`${LLMSPY_BASE}/api/export?${q}`);
  return res.ok ? await res.text() : '';
}
