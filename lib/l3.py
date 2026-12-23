#!/usr/bin/env python3
"""L3 cross-layer driver: packaged Electron + local KERNEL_ROOT + mock provider + LLMSpy."""
import argparse
import json
import os
import sys
import urllib.request

DESKTOP_EXE = (r"C:\Users\q9079\WorkBuddy AI\workbody.work\Roost-Desktop"
               r"\upstream\deepseek-harness\apps\desktop\.desktop-build"
               r"\targets\win-x64\unsigned-artifacts\win-unpacked\Roost Desktop.exe")
PLAYWRIGHT_161 = (r"C:\Users\q9079\WorkBuddy AI\workbody.work\Roost-Desktop"
                  r"\packaging\node_modules\.pnpm\playwright@1.61.1\node_modules\playwright")
KERNEL_ROOT = r"C:\Users\q9079\WorkBuddy AI\workbody.work\roost-test-harness\fixture\kernel-root"
HARNESS = r"C:\Users\q9079\WorkBuddy AI\workbody.work\roost-test-harness"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--scenario", required=True)
    ap.add_argument("--fixture-home", required=True)
    ap.add_argument("--report", required=True)
    ap.add_argument("--timeout", type=int, default=90000)
    args = ap.parse_args()

    sys.path.insert(0, PLAYWRIGHT_161)
    from playwright.sync_api import sync_playwright

    profile = os.path.join(args.fixture_home, "profile")
    data = os.path.join(args.fixture_home, "data")
    for d in [profile, data, os.path.join(profile, "temp"), os.path.join(profile, "roaming"), os.path.join(profile, "local")]:
        os.makedirs(d, exist_ok=True)
    env = {k: v for k, v in os.environ.items() if k.lower() in {
        "path", "pathext", "systemroot", "windir", "comspec", "programdata", "programfiles",
        "programfiles(x86)", "systemdrive", "os", "processor_architecture", "temp", "tmp"}}
    env.update({
        "PATH": os.path.join(os.environ.get("SystemRoot", r"C:\Windows"), "System32") + ";" + os.environ.get("SystemRoot", r"C:\Windows"),
        "TEMP": os.path.join(profile, "temp"), "TMP": os.path.join(profile, "temp"),
        "HOME": profile, "USERPROFILE": profile,
        "APPDATA": os.path.join(profile, "roaming"), "LOCALAPPDATA": os.path.join(profile, "local"),
        "ROOST_HOME": args.fixture_home,
        "ROOST_DESKTOP_DATA_ROOT": data,
        "ROOST_DESKTOP_MANAGED": "1",
        "ROOST_DESKTOP_KERNEL_ROOT": KERNEL_ROOT,
        "DEEPSEEK_BASE_URL": f"http://127.0.0.1:8080/@roost-test-{args.scenario}/mock",
        "DEEPSEEK_API_KEY": "local-test-key",
        "ROOST_MOCK_API_KEY": "local-test-key",
    })

    report = {"schemaVersion": 1, "suite": "l3", "scenario": args.scenario,
              "executable": DESKTOP_EXE, "kernelRoot": KERNEL_ROOT,
              "providerBaseURL": env["DEEPSEEK_BASE_URL"], "findings": [], "steps": []}
    errors = []
    with sync_playwright() as p:
        desktop = p.chromium.launch(executable_path=DESKTOP_EXE,
                                    env=env, args=[], chromium_sandbox=True, timeout=45000)
        try:
            import time
            deadline = time.time() + args.timeout / 1000
            page = None
            while time.time() < deadline:
                for w in desktop.windows():
                    if w.url.startswith("dsh-app://app/"):
                        page = w
                        break
                if page:
                    break
                time.sleep(0.2)
            if not page:
                report["findings"].append({"level": "P0", "type": "window_timeout", "expected": "dsh-app://app/**", "actual": [w.url for w in desktop.windows()]})
            else:
                page.set_default_timeout(35000)
                page.on("pageerror", lambda exc: errors.append(str(exc)))
                report["steps"].append("window_opened")
                report["product"] = page.evaluate("() => window.dshDesktop?.productMetadata?.() || null")
                os.makedirs(os.path.dirname(args.report), exist_ok=True)
                page.screenshot(path=args.report + ".png", full_page=False)
                report["screenshot"] = args.report + ".png"
        finally:
            desktop.close()
    if errors:
        report["findings"].append({"level": "P0", "type": "pageerror", "expected": "no fatal JS errors", "actual": " | ".join(errors[:3])})
    try:
        project = f"roost-test-{args.scenario}"
        req = urllib.request.urlopen(f"http://127.0.0.1:8080/api/requests?project={project}&limit=50", timeout=5)
        report["llmspyRequests"] = len(json.loads(req.read().decode()))
    except Exception as e:
        report["llmspyRequests"] = 0
        report["findings"].append({"level": "P1", "type": "llmspy_unreachable", "expected": "reachable", "actual": str(e)})
    report["exitCode"] = 1 if any(f["level"] == "P0" for f in report["findings"]) else 2 if report["findings"] else 0
    report["ok"] = report["exitCode"] == 0
    os.makedirs(os.path.dirname(args.report), exist_ok=True)
    with open(args.report, "w", encoding="utf-8") as f:
        json.dump(report, f, ensure_ascii=False, indent=2)
    print(json.dumps(report, ensure_ascii=False, indent=2))
    sys.exit(report["exitCode"])


if __name__ == "__main__":
    main()
