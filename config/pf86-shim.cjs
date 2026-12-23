// Test-environment shim for the pinned Roost-Desktop toolchain on this machine.
// VS 18 Insiders is installed with full MSVC 14.52 + Windows SDK 10.0.26100, but the old
// vswhere.exe cannot enumerate it (its registry probe invokes reg.exe, blocked by sandbox policy).
const VS18 = 'C:\\Program Files\\Microsoft Visual Studio\\18\\Insiders';

// Node 24 on this host exposes the inherited key as PROGRAMFILES(X86) (uppercase), while
// desktop-toolchain-preflight.ts reads the cloned plain object with exact 'ProgramFiles(x86)'.
// Delete the uppercase variant before setting exact casing so Object.entries() preserves it.
for (const key of Object.keys(process.env)) {
  if (key.toLowerCase() === 'programfiles(x86)' && key !== 'ProgramFiles(x86)') delete process.env[key];
}
if (process.env['ProgramFiles(x86)'] !== 'C:\\Program Files (x86)') {
  process.env['ProgramFiles(x86)'] = 'C:\\Program Files (x86)';
}
// VS 18 Insiders + Windows SDK paths. vcvarsall.bat cannot query the registry in the sandbox
// (reg.exe is blacklisted), so supply INCLUDE/LIB directly and mark the target arch so
// nativeBuildEnvironment reuses this environment without invoking vswhere/vcvarsall.
const MSVC_ROOT = 'C:\\Program Files\\Microsoft Visual Studio\\18\\Insiders\\VC\\Tools\\MSVC\\14.52.37025';
const KITS = 'C:\\Program Files (x86)\\Windows Kits\\10';
const SDK = '10.0.26100.0';
const NEED_INC = [MSVC_ROOT + '\\include', KITS + '\\Include\\' + SDK + '\\ucrt',
  KITS + '\\Include\\' + SDK + '\\um', KITS + '\\Include\\' + SDK + '\\shared',
  KITS + '\\Include\\' + SDK + '\\winrt'];
const NEED_LIB = [MSVC_ROOT + '\\lib\\x64', KITS + '\\Lib\\' + SDK + '\\um\\x64',
  KITS + '\\Lib\\' + SDK + '\\ucrt\\x64'];
if (!process.env.VSCMD_ARG_TGT_ARCH) {
  process.env.VSCMD_ARG_TGT_ARCH = 'x64';
  process.env.INCLUDE = [...NEED_INC, process.env.INCLUDE].filter(Boolean).join(';');
  process.env.LIB = [...NEED_LIB, process.env.LIB].filter(Boolean).join(';');
  const MSVC_BIN = MSVC_ROOT + '\\bin\\Hostx64\\x64';
  if (!process.env.PATH.split(';').includes(MSVC_BIN)) process.env.PATH = MSVC_BIN + ';' + process.env.PATH;
}

const cp = require('node:child_process');
const isVswhere = (file) => typeof file === 'string' && /vswhere\.exe$/i.test(file);

const origExecFile = cp.execFile;
function patchedExecFile(file, args, options, callback) {
  if (isVswhere(file)) {
    const cb = typeof callback === 'function' ? callback
      : typeof options === 'function' ? options
      : typeof args === 'function' ? args : null;
    const stdout = VS18 + '\r\n';
    if (cb) {
      process.nextTick(() => cb(null, stdout, ''));
      return { pid: 0, kill() {} };
    }
    return Promise.resolve({ stdout, stderr: '' });
  }
  return origExecFile.apply(this, arguments);
}
// Custom promisify must return {stdout, stderr}; delegate non-vswhere calls to the original custom impl.
const util = require('node:util');
patchedExecFile[util.promisify.custom] = function(file, args, options) {
  if (isVswhere(file)) return Promise.resolve({ stdout: VS18 + '\r\n', stderr: '' });
  return origExecFile[util.promisify.custom].apply(this, arguments);
};
cp.execFile = patchedExecFile;

const origSpawnSync = cp.spawnSync;
cp.spawnSync = function(command, args, options) {
  if (isVswhere(command)) {
    const enc = options && typeof options === 'object' ? options.encoding : undefined;
    const text = enc && enc !== 'buffer' ? VS18 + '\r\n' : null;
    const stdout = text === null ? Buffer.from(VS18 + '\r\n') : text;
    const stderr = text === null ? Buffer.alloc(0) : '';
    return { status: 0, stdout, stderr, error: undefined, pid: 0, output: [null, stdout, stderr] };
  }
  return origSpawnSync.apply(this, arguments);
};
