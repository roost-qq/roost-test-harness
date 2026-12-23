"""Compile Desktop native addons using the locally installed VS 18 Insiders MSVC toolchain."""
import os
import subprocess

S = os.sep
R = "C:" + S + "Users" + S + "q9079" + S + "WorkBuddy AI" + S + "workbody.work" + S + "Roost-Desktop"
VCVARS = "C:" + S + "Program Files" + S + "Microsoft Visual Studio" + S + "18" + S + "Insiders" + S + "VC" + S + "Auxiliary" + S + "Build" + S + "vcvars64.bat"
NODE_DIR = R + S + ".tools" + S + "node-v24.22.3-win-x64"
NODE = NODE_DIR + S + "node.exe"
TSX = R + S + "upstream" + S + "deepseek-harness" + S + "node_modules" + S + ".pnpm" + S + "tsx@4.23.13" + S + "node_modules" + S + "tsx" + S + "dist" + S + "cli.mjs"
SHIM = "C:/Users/q9079/WorkBuddy AI/workbody.work/roost-test-harness/config/pf86-shim.cjs"

# vcvars64 first, then VSCMD_ARG_TGT_ARCH so nativeBuildEnvironment reuses the developer env
# (avoids vswhere which does not list VS 18 Insiders).
KITS = "C:" + S + "Program Files (x86)" + S + "Windows Kits" + S + "10"
SDK = "10.0.26100.0"
MSVC = ("C:" + S + "Program Files" + S + "Microsoft Visual Studio" + S + "18" + S + "Insiders"
        + S + "VC" + S + "Tools" + S + "MSVC" + S + "14.52.37025")
SDK_INC = (f'{MSVC}{S}include;'
           f'{KITS}{S}Include{S}{SDK}{S}ucrt;{KITS}{S}Include{S}{SDK}{S}um;'
           f'{KITS}{S}Include{S}{SDK}{S}shared;{KITS}{S}Include{S}{SDK}{S}winrt')
SDK_LIB = f'{MSVC}{S}lib{S}x64;{KITS}{S}Lib{S}{SDK}{S}um{S}x64;{KITS}{S}Lib{S}{SDK}{S}ucrt{S}x64'

cmd = (f'call "{VCVARS}" && '
       f'set "INCLUDE={SDK_INC};%INCLUDE%" && '
       f'set "LIB={SDK_LIB};%LIB%" && '
       f'"{NODE}" "{TSX}" native/shared-texture/scripts/build.ts --arch x64')
env = os.environ.copy()
env["HTTPS_PROXY"] = "http://127.0.0.1:31181"
env["HTTP_PROXY"] = "http://127.0.0.1:31181"
env["NODE_OPTIONS"] = f'--use-system-ca --require="{SHIM}"'
env["PATH"] = NODE_DIR + ";" + env.get("PATH", "")
print("CMD:", cmd, flush=True)
p = subprocess.run("cmd.exe /d /c " + cmd,
                   cwd=R + S + "upstream" + S + "deepseek-harness" + S + "apps" + S + "desktop", env=env)
print("EXIT", p.returncode, flush=True)
raise SystemExit(p.returncode)
