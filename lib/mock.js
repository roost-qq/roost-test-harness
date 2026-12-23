import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { VIDAIMOCK_EXE, VIDAIMOCK_BASE_CONFIG, VIDAIMOCK_PORT, VIDAIMOCK_BASE, localFetch } from './paths.js';
import { compileScenarioTemplate, compileAnthropicTemplates } from './template.js';

function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) copyDir(s, d);
    else fs.copyFileSync(s, d);
  }
}

/** 为单个 run 生成隔离的 VidaiMock config-dir（含按场景编译的 Tera 模板）。 */
export function prepareRunConfig(runDir, scenario) {
  const configDir = path.join(runDir, 'mock-config');
  copyDir(VIDAIMOCK_BASE_CONFIG, configDir);
  const template = compileScenarioTemplate(scenario);
  // 使用独立模板文件名并显式改 provider 的 response_template，避免与内嵌同名模板的加载优先级冲突
  fs.writeFileSync(path.join(configDir, 'templates', 'openai', 'roost-scenario.json.j2'), template, 'utf8');
  fs.writeFileSync(path.join(runDir, 'compiled-chat.json.j2'), template, 'utf8');
  const providerFile = path.join(configDir, 'providers', 'openai.yaml');
  let src = fs.readFileSync(providerFile, 'utf8');
  // Windows 下磁盘模板注册名使用反斜杠，内嵌模板使用正斜杠
  src = src.replace('response_template: "openai/chat.json.j2"', "response_template: 'openai\\roost-scenario.json.j2'");
  if (scenario.mock?.errorStatus) {
    src = src.replace(/priority: 1/, `priority: 1\nstatus_code: "${Number(scenario.mock.errorStatus)}"`);
  }
  fs.writeFileSync(providerFile, src, 'utf8');

  // Anthropic Messages 协议（打包版 DSH 默认 provider）——与 OpenAI 模板共享同一场景步骤
  const anthropicTemplates = compileAnthropicTemplates(scenario);
  for (const [name, body] of Object.entries(anthropicTemplates)) {
    fs.writeFileSync(path.join(configDir, 'templates', 'anthropic', name), body, 'utf8');
  }
  const anthropicFile = path.join(configDir, 'providers', 'anthropic.yaml');
  let aSrc = fs.readFileSync(anthropicFile, 'utf8');
  aSrc = aSrc.replace('response_template: "anthropic/message.json.j2"', "response_template: 'anthropic\\roost-anthropic.json.j2'");
  aSrc = aSrc.replace('template_path: "anthropic/stream/start.json.j2"', "template_path: 'anthropic\\roost-anthropic-start.json.j2'");
  aSrc = aSrc.replace('template_path: "anthropic/stream/delta.json.j2"', "template_path: 'anthropic\\roost-anthropic-delta.json.j2'");
  aSrc = aSrc.replace('template_path: "anthropic/stream/stop.json.j2"', "template_path: 'anthropic\\roost-anthropic-stop.json.j2'");
  fs.writeFileSync(anthropicFile, aSrc, 'utf8');
  return configDir;
}

function stopByPort(port) {
  try {
    const out = execFileSync('netstat', ['-ano', '-p', 'TCP'], { encoding: 'utf8' });
    const pids = new Set();
    for (const line of out.split('\n')) {
      if (!line.includes(`:${port} `) || !/\sLISTENING\s/i.test(line)) continue;
      const pid = line.trim().split(/\s+/).pop();
      if (/^\d+$/.test(pid)) pids.add(pid);
    }
    for (const pid of pids) {
      try {
        const info = execFileSync('powershell', ['-NoProfile', '-Command',
          `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").Name`], { encoding: 'utf8' }).trim();
        if (/^vidaimock\.exe$/i.test(info)) execFileSync('taskkill', ['/PID', pid, '/F'], { stdio: 'ignore' });
      } catch { /* ignore non-vidaimock listeners */ }
    }
  } catch { /* no netstat */ }
}

export async function stopMock(port = VIDAIMOCK_PORT) {
  stopByPort(port);
  for (let i = 0; i < 20; i++) {
    try {
      await localFetch(`${VIDAIMOCK_BASE}/ping`, { signal: AbortSignal.timeout(400) });
    } catch { return true; }
    await new Promise(r => setTimeout(r, 100));
  }
  return false;
}

export async function startMock(configDir, port = VIDAIMOCK_PORT) {
  await stopMock(port);
  const child = spawn(VIDAIMOCK_EXE, ['--seen', '--port', String(port), '--config-dir', configDir], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let logs = '';
  child.stdout.on('data', d => { logs += d.toString(); });
  child.stderr.on('data', d => { logs += d.toString(); });
  for (let i = 0; i < 60; i++) {
    if (child.exitCode !== null) throw new Error(`vidaimock exited ${child.exitCode}: ${logs.slice(-1000)}`);
    try {
      const res = await localFetch(`http://127.0.0.1:${port}/status`, { signal: AbortSignal.timeout(400) });
      if (res.ok) {
        if (/Failed to parse template|template not found/i.test(logs)) {
          child.kill('SIGKILL');
          throw new Error(`vidaimock template error: ${logs.slice(-1500)}`);
        }
        const st = await res.json();
        if (path.resolve(st.config_dir || '') === path.resolve(configDir)) return child;
      }
    } catch { /* not ready */ }
    await new Promise(r => setTimeout(r, 100));
  }
  child.kill('SIGKILL');
  throw new Error(`vidaimock not ready on ${port}: ${logs.slice(-1000)}`);
}

export async function seenClear() {
  await localFetch(`${VIDAIMOCK_BASE}/seen?clear=1`, { signal: AbortSignal.timeout(4000) });
}

export async function seenEntries() {
  const res = await localFetch(`${VIDAIMOCK_BASE}/seen`, { signal: AbortSignal.timeout(4000) });
  return res.ok ? await res.json() : [];
}
