#!/usr/bin/env python3
"""巡检云 Windows 客户端（只读）。

检查项：进程在不在、日志有没有停、企微登录态、选人窗阻塞、最近发送。
凭据读 `过程文件/.client-ssh.json`（不提交），本文件只存逻辑。

用法：
    python scripts/check-windows-client.py            # 两台都查
    python scripts/check-windows-client.py factory    # 只查工厂测试服
"""
from __future__ import annotations

import base64
import json
import sys
from pathlib import Path

import paramiko

ROOT = Path(__file__).resolve().parents[1]
CREDS = ROOT / "过程文件" / ".client-ssh.json"

REMOTE = r'''
import json, os, subprocess, sys, time
from datetime import datetime

sys.stdout.reconfigure(encoding="utf-8")

log = r"C:\agent\logs\pilot.log"
out = {}
out["log_exists"] = os.path.exists(log)
out["log_age_s"] = int(time.time() - os.path.getmtime(log)) if out["log_exists"] else -1

text = ""
if out["log_exists"]:
    raw = open(log, "rb").read()[-500000:]
    for enc in ("utf-8", "gbk"):
        try:
            text = raw.decode(enc)
            break
        except UnicodeDecodeError:
            continue
    else:
        text = raw.decode("utf-8", "ignore")
lines = text.splitlines()
prefix = time.strftime("[%Y-%m-%d")
today = [l for l in lines if l.startswith(prefix)]

def pick(needle):
    for line in reversed(today):
        if needle in line:
            return line[:160]
    return ""

def age(line):
    if not line:
        return -1
    try:
        return int(time.time() - datetime.strptime(line[1:20], "%Y-%m-%d %H:%M:%S").timestamp())
    except Exception:
        return -1

out["today_lines"] = len(today)
out["sent_total"] = sum(1 for l in today if "outcome=sent" in l)
out["blocked_total"] = sum(1 for l in today if "outcome=blocked" in l)
out["picker_total"] = sum(1 for l in today if "recipient_picker_open" in l)
for key, needle in (("last_sent", "outcome=sent"),
                    ("last_blocked", "outcome=blocked"),
                    ("last_picker", "recipient_picker_open"),
                    ("last_login", "login_required"),
                    ("last_window", "window_unavailable")):
    line = pick(needle)
    out[key] = line
    out[key + "_age_s"] = age(line)
out["tail"] = today[-1][:160] if today else ""

try:
    proc = subprocess.run(["tasklist", "/FI", "IMAGENAME eq python.exe", "/FO", "CSV", "/NH"],
                          capture_output=True, text=True, timeout=15)
    out["python_procs"] = proc.stdout.count("python.exe")
except Exception as exc:
    out["python_procs"] = -1
    out["proc_error"] = f"{type(exc).__name__}: {exc}"

print(json.dumps(out, ensure_ascii=False))
'''


def check(name: str, conf: dict) -> dict:
    result = {"name": name, "label": conf.get("label", name), "host": conf["host"]}
    try:
        transport = paramiko.Transport((conf["host"], 22))
        transport.connect(username=conf["user"], password=conf["password"])
        chan = transport.open_session()
        chan.settimeout(60)
        payload = base64.b64encode(REMOTE.encode()).decode()
        chan.exec_command(
            'cd /d C:\\PROGRA~1\\Python311 && python.exe -c '
            f'"import base64;exec(base64.b64decode(\'{payload}\').decode(\'utf-8\'))"'
        )
        raw = chan.makefile("rb").read() + chan.makefile_stderr("rb").read()
        transport.close()
        text = raw.decode("utf-8", "ignore").strip()
        line = next((item for item in reversed(text.splitlines()) if item.startswith("{")), "")
        result.update(json.loads(line) if line else {"error": text[:200] or "no output"})
    except Exception as exc:  # noqa: BLE001
        result["error"] = f"{type(exc).__name__}: {exc}"
    return result


def verdict(item: dict) -> tuple[str, list[str]]:
    if "error" in item:
        return "不可达", [item["error"]]
    problems: list[str] = []
    if not item.get("log_exists"):
        problems.append("找不到 pilot.log")
    elif item.get("log_age_s", -1) > 300:
        problems.append(f"日志已 {item['log_age_s'] // 60} 分钟没有新行，进程可能停了")
    if item.get("python_procs", 1) == 0:
        problems.append("没有 python 进程，自动回复没在跑")
    picker_age = item.get("last_picker_age_s", -1)
    if 0 <= picker_age <= 600:
        problems.append(f"被选人窗挡住（{picker_age} 秒前仍在重试），需人工按 Esc")
    login_age = item.get("last_login_age_s", -1)
    if 0 <= login_age <= 600:
        problems.append(f"企微掉登录（{login_age} 秒前），需扫码")
    return ("异常" if problems else "正常"), problems


def main() -> int:
    creds = json.loads(CREDS.read_text(encoding="utf-8"))
    only = sys.argv[1] if len(sys.argv) > 1 else ""
    rows = [check(name, conf) for name, conf in creds.items() if not only or name == only]
    abnormal = 0
    for item in rows:
        state, problems = verdict(item)
        if state == "异常":
            abnormal += 1
        print(f"[{item['label']} {item['host']}] {state}")
        if problems:
            for problem in problems:
                print(f"  - {problem}")
        if "error" not in item:
            print(f"  今日: 发送 {item.get('sent_total', 0)} 条 / 阻塞 {item.get('blocked_total', 0)} 次"
                  f" / 选人窗重试 {item.get('picker_total', 0)} 次 / python 进程 {item.get('python_procs', '?')}")
            if item.get("last_sent"):
                print(f"  最近发送: {item['last_sent'][1:20]}")
            if item.get("tail"):
                print(f"  日志末行: {item['tail']}")
    return 1 if abnormal else 0


if __name__ == "__main__":
    raise SystemExit(main())
