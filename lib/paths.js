import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const HARNESS_ROOT = path.resolve(__dirname, '..');
export const WORKSPACE = path.resolve(HARNESS_ROOT, '..');
export const ROOST_DESKTOP = path.join(WORKSPACE, 'Roost-Desktop');
export const DSH_ROOST = path.join(WORKSPACE, 'douluo', 'dsh-roost');
export const VENDOR = path.join(HARNESS_ROOT, 'vendor');

export const NODE26 = 'C:/Program Files/nodejs/node.exe';
export const LLMSPY_CLI = path.join(VENDOR, 'node_modules', 'llmspy', 'proxy', 'dist', 'cli.js');
export const VIDAIMOCK_EXE = path.join(HARNESS_ROOT, 'bin', 'vidaimock', 'vidaimock.exe');
export const VIDAIMOCK_BASE_CONFIG = path.join(HARNESS_ROOT, 'config', 'base');

export const LLMSPY_PORT = Number(process.env.ROOST_HARNESS_LLMSPY_PORT || 8080);
export const VIDAIMOCK_PORT = Number(process.env.ROOST_HARNESS_MOCK_PORT || 8100);
export const LLMSPY_BASE = `http://127.0.0.1:${LLMSPY_PORT}`;
export const VIDAIMOCK_BASE = `http://127.0.0.1:${VIDAIMOCK_PORT}`;
export const UPSTREAM_NAME = 'mock';
export const PROXY = 'http://127.0.0.1:31181';

export const RUNS_DIR = path.join(HARNESS_ROOT, 'runs');
export const REPORTS_DIR = path.join(HARNESS_ROOT, 'reports');
export const SCENARIOS_DIR = path.join(HARNESS_ROOT, 'scenarios');
export const FINDINGS_STATE = path.join(HARNESS_ROOT, 'reports', 'review-state.json');
export const DSH_HOME = path.join(os.homedir(), '.dsh');

export function providerBaseUrl(scenarioId) {
  // LLMSpy forwards /@project/mock/<rest> to UPSTREAMS.mock + <rest>;
  // keep /v1 in the request path so both OpenAI chat and Anthropic messages land on VidaiMock /v1/*.
  return `${LLMSPY_BASE}/@roost-test-${scenarioId}/${UPSTREAM_NAME}/v1`;
}

export function localFetch(url, opts = {}) {
  return fetch(url, { ...opts, signal: opts.signal ?? AbortSignal.timeout(15000) });
}
