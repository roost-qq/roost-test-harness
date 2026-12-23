#!/usr/bin/env python3
"""L2/L3 GUI driver: Playwright + system Edge, outputs findings-compatible JSON."""
import argparse
import json
import os
import sys
from playwright.sync_api import sync_playwright

EDGE = r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"
DESKTOP_EXE = (r"C:\Users\q9079\WorkBuddy AI\workbody.work\Roost-Desktop"
               r"\upstream\deepseek-harness\apps\desktop\.desktop-build"
               r"\targets\win-x64\unsigned-artifacts\win-unpacked\Roost Desktop.exe")
PLAYWRIGHT_161 = (r"C:\Users\q9079\WorkBuddy AI\workbody.work\Roost-Desktop"
                  r"\packaging\node_modules\.pnpm\playwright@1.61.1\node_modules\playwright")


def env_error(msg):
    print(json.dumps({"ok": False, "exitCode": 3, "error": msg}, ensure_ascii=False, indent=2))
    sys.exit(3)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--suite", default="shell")
    ap.add_argument("--url", default="")
    ap.add_argument("--report", required=True)
    ap.add_argument("--mock", action="store_true")
    ap.add_argument("--scenario", default="")
    args = ap.parse_args()

    if args.suite == "electron":
        missing = []
        if not os.path.exists(DESKTOP_EXE):
            missing.append("packaged Electron: " + DESKTOP_EXE)
        if not os.path.isdir(PLAYWRIGHT_161):
            missing.append("Playwright 1.61.1 for Electron scripts: " + PLAYWRIGHT_161)
        if missing:
            env_error("L2/L3 packaged-Electron prerequisites missing:\n  - " + "\n  - ".join(missing))
        if args.suite == "electron":
            print(json.dumps({"ok": True, "exitCode": 0, "suite": "electron",
                              "executable": DESKTOP_EXE,
                              "note": "Use harness gui --suite=<phase5-*> to invoke packaged smoke scripts"},
                             ensure_ascii=False, indent=2))
            return

    if args.suite == "shell":
        if not args.url:
            env_error("--suite=shell requires --url <http://127.0.0.1:port>")
        findings = []
        errors = []
        with sync_playwright() as p:
            browser = p.chromium.launch(executable_path=EDGE, headless=True)
            page = browser.new_page(viewport={"width": 1440, "height": 900})
            page.on("pageerror", lambda exc: errors.append(str(exc)))
            resp = page.goto(args.url, wait_until="domcontentloaded", timeout=20000)
            status = resp.status if resp else 0
            if status >= 400:
                findings.append({"level": "P0", "type": "status", "expected": "< 400", "actual": str(status)})
            overflow = page.evaluate("() => document.documentElement.scrollWidth - document.documentElement.clientWidth")
            if overflow > 2:
                findings.append({"level": "P1", "type": "horizontal_overflow", "expected": "<= 2px", "actual": f"{overflow}px"})
            if errors:
                findings.append({"level": "P0", "type": "pageerror", "expected": "no fatal JS errors", "actual": " | ".join(errors[:3])})
            os.makedirs(os.path.dirname(args.report), exist_ok=True)
            page.screenshot(path=args.report + ".png", full_page=True)
            browser.close()
        result = {"schemaVersion": 1, "suite": "shell", "url": args.url, "status": status,
                  "findings": findings, "screenshot": args.report + ".png",
                  "exitCode": 1 if any(f["level"] == "P0" for f in findings) else 2 if findings else 0}
        result["ok"] = result["exitCode"] == 0
        with open(args.report, "w", encoding="utf-8") as f:
            json.dump(result, f, ensure_ascii=False, indent=2)
        print(json.dumps(result, ensure_ascii=False, indent=2))
        sys.exit(result["exitCode"])
    env_error("unknown suite: " + args.suite)


if __name__ == "__main__":
    main()
