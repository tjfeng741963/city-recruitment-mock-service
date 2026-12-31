"""自动回复：轮询本地解密库 → 登记到 reply_log → 按队列逐条回复。

设计约束（照 wecom_io 的做法，不自己发明）：
- 读：只读解密后的 SQLite（含 WAL 叠加），**零输入事件**
- 写：完整交给 `wecom_io_core.send.send()`，动作序列一行不改
- **所有会话**都监听（排除企微自带的应用/系统会话），按到达顺序排队
- 记录：本地 `reply_log.db`，状态 pending/sent/failed/skipped
- **重启后自动补发** pending 与 failed 的条目

场景与回复：
    该会话还没回过 → reply_first（默认 "1"）
    已经回过       → reply_next （默认 "233"）

用法：
    uv run python autopilot.py --watch        # 常驻
    uv run python autopilot.py --once         # 扫一轮
    uv run python autopilot.py --once --dry   # 只登记不发送
    uv run python autopilot.py --list         # 看回复历史
    uv run python autopilot.py --reset        # 把待发条目全部作废

上报与心跳（纯 HTTP，零键鼠事件）：
    每 30 秒向服务端发一次设备心跳 + 增量上报本地新消息；
    同一周期顺带向 Node 桥接（4222）报一次设备心跳（双通道）；
    主循环每轮先自检企微状态，非 online 时**一条都不发**，只继续心跳。

人工指令（4222 控制台主动发消息）：
    每 10 秒向桥接 claim 一条人工指令，用同一套键鼠发送函数真实发出，
    成功/失败都回执（receipts）；与自动回复串行 + 共享冷却，不会同时抢键鼠。
"""

from __future__ import annotations

import argparse
import ctypes
import getpass
import json
import math
import os
import re
import sqlite3
import struct
import subprocess
import sys
import tempfile
import unicodedata
import threading
from copy import deepcopy
import difflib
import time
import traceback
from contextlib import closing, contextmanager
from ctypes import wintypes as wt
from datetime import datetime, timezone
from hashlib import sha256
from pathlib import Path, PureWindowsPath
from time import monotonic
from urllib.parse import quote
from urllib.error import HTTPError
from uuid import uuid4

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT))

# 计划任务用 pythonw.exe 拉起本进程，进程本身没有控制台。此时 subprocess 启动
# tasklist / python.exe 这类控制台程序，Windows 会为每个子进程新建一个控制台窗口
# ——屏幕上就是「隔一会儿跳一下的黑窗口」（每轮自检闪一次）。CREATE_NO_WINDOW
# 让子进程继承「无控制台」，不再弹窗；非 Windows 平台取 0，参数无效但无害。
_CREATE_NO_WINDOW = 0x08000000 if sys.platform == "win32" else 0

LOG_DIR = ROOT / "logs"
LOG_PATH = LOG_DIR / "run.log"
# Small local protocol consumed by the Windows management window.  It is kept
# next to the existing logs so it survives code updates but is never packaged
# as source or sent to the server.
CLIENT_STATE_PATH = LOG_DIR / "client-state.json"
# 单文件 20MB，保留 5 份（run.log.1 .. run.log.5），总上限约 120MB。
LOG_MAX_BYTES = int(os.environ.get("AGENT_LOG_MAX_BYTES", 20 * 1024 * 1024))
LOG_BACKUP_COUNT = max(1, int(os.environ.get("AGENT_LOG_BACKUPS", 5)))
_log_lock = threading.Lock()


def write_client_state(
    status: str,
    *,
    detail: str = "",
    wecom_state: str | None = None,
    error: str = "",
) -> None:
    """Publish startup/business readiness for the local Windows manager.

    The file is deliberately written atomically.  A manager reading during a
    transition sees either the previous complete state or the new complete
    state, never a half-written JSON document.  State writes are best effort:
    they must not turn a login or database problem into a second crash.
    """
    if status not in {"starting", "waiting_wecom", "waiting_login", "initializing", "ready", "failed", "stopped"}:
        raise ValueError(f"invalid client state: {status}")
    payload = {
        "status": status,
        "pid": os.getpid(),
        "updated_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "detail": str(detail or ""),
    }
    if wecom_state:
        payload["wecom_state"] = wecom_state
    if error:
        payload["error"] = str(error)
    try:
        LOG_DIR.mkdir(parents=True, exist_ok=True)
        tmp = CLIENT_STATE_PATH.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(payload, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
        os.replace(tmp, CLIENT_STATE_PATH)
    except Exception:  # noqa: BLE001
        pass

# pythonw.exe 启动时没有控制台，sys.stdout / sys.stderr 是 None：print、reconfigure
# 都会抛异常。2026-11-16 实测这样跑一轮日志就全丢、drain 循环还会被日志异常打断。
# 统一兜底成空写入器，真正的日志由 log() 直接落文件。
if sys.stdout is None:
    sys.stdout = open(os.devnull, "w", encoding="utf-8")
if sys.stderr is None:
    sys.stderr = open(os.devnull, "w", encoding="utf-8")

from wecom_io_core import win  # noqa: E402

win.set_dpi_aware()

import compat  # noqa: E402
import echo_guard  # noqa: E402
import login_watch  # noqa: E402
import login_qr  # noqa: E402
import login_refresh  # noqa: E402
import login_code  # noqa: E402
import media_fetch  # noqa: E402
import reply_store as rlog  # noqa: E402
import client as agent_client  # noqa: E402
import register as agent_register  # noqa: E402
import remote_config as remote_cfg  # noqa: E402
import favorite_sync  # noqa: E402
import flow_state as flow_state_mod  # noqa: E402

# 剪贴板兼容 + 长消息解析 + 进会话后点输入框。
# 抢前台仍用 core/win.py 原版（ShowWindow + AttachThreadInput）；compat 里
# 自己加 Alt / 点标题栏的版本会把焦点带偏，实测必失败，所以不启用。
compat.apply()
compat.apply_pb_text()   # 长消息（>127 字节）的长度前缀不是合法 UTF-8，原解析会丢成空
# 2026-11-07 实测：本版企业微信回车进会话后焦点不会自动落在输入框，
# 后续 Ctrl+A/Delete/Ctrl+V 全落在别处，verify_input_box 永远读到哨兵，
# 发送在「输入框校验」处中止。这个补丁本来就是为这个现象写的，之前被
# test_autopilot_sender_baseline 冻结；现在解冻（只解这一个，不动动作序列）。
compat.apply_click_input()
# 单一比例点会打偏（会话列表宽度、窗口布局变化）：校验失败时换候选点重试。
compat.apply_input_focus_retry()

from wecom_io_core import send as core_send  # noqa: E402
from wecom_io_core.store import Store, find_data_dir, _pb_text, direction_of  # noqa: E402
import recipient_locator  # noqa: E402
import location_card  # noqa: E402  # 原生位置卡：按坐标生成并粘贴发送
import remark as remark_ui  # noqa: E402  # 给客户设置备注（同名撞车时用）

# 企微自带的应用/系统会话，前缀命中就不回复
SYSTEM_PREFIXES = (
    "Y:", "E:", "M:", "O:",
    "MAIL", "CLOUD_DISK_ASSIST", "APPROVAL", "WORK_JOURNAL", "ANNOUNCE",
)

# 官方服务号：id 也是 S: 开头，只能按名字排除
SYSTEM_NAMES = (
    "企业微信团队", "我的客服", "微信团队", "服务通知", "通讯录助手",
    "文件传输助手", "企业微信", "智能总结", "智能机器人",
)

DEFAULTS = {
    "target": "all",
    "data_dir": "",
    "reply_first": "1",
    "reply_next": "233",
    "interval": 3.0,
    "cooldown": 8.0,
    "backfill_hours": 1.0,   # 首次初始化时，只把最近 N 小时的消息当作待补发
    "brain": None,           # {"mode":"kb","base_url":...} 时走知识库，否则固定文本
    "register_key": "",      # 空=关闭自注册；填了就在缺 token 时自动注册
    "device_name": "",       # 注册时展示的名字，留空用 device_code
}

# 进程退出码：企微账号目录变了，需要守护进程（计划任务）用新进程重新解析。
# 用非 0 值是为了让「正常退出」和「需要重启」在日志/计划任务里能分辨。
ACCOUNT_SWITCH_EXIT_CODE = 3


def _login_identity(expected: str, directory: Path | None) -> tuple[bool, str]:
    """Match full identities. A directory name is only a hint for the conflict display."""
    try:
        current = find_data_dir()
        if current and current.parent.name != expected:
            return False, current.parent.name
        return bool(current and (directory is None or current.resolve() == directory.resolve())), ""
    except (OSError, RuntimeError, KeyError):
        return False, ""


def account_switched(data_dir):
    """当前生效的企微账号目录是否已经不是 data_dir 了；变了就返回新目录。

    为什么需要（远端 2026-11-17 线上实测，合并时移植）：企微每个账号在
    Documents/WXWork/<vid>/Data 下有独立数据目录，Store 只在**启动时**解析一次，
    之后主循环一直盯着这一个目录。换账号（退登录再扫码）后旧目录不再写入，
    wal_signature 永远不变 → 扫不到任何新消息，日志只有「上报：无新增消息」，
    看起来像客户端在正常工作。只做判断不做热切换：换账号等于整套上下文都换，
    直接退出（退出码 3）让计划任务重新拉起最稳。
    """
    if not data_dir:
        return None
    try:
        current = find_data_dir()
    except Exception:  # noqa: BLE001 目录读不到就当下次再说，绝不能因此崩掉
        return None
    if not current:
        return None
    try:
        if Path(data_dir).resolve() == Path(current).resolve():
            return None
    except OSError:
        return None
    return current


_last_reply_at = 0.0
# 连续发送失败计数（自动回复 drain 用）。失败也消耗冷却，且连续失败把间隔
# 拉长到最多 4 倍：2026-11-16 实测失败"零成本"立即重试下一个会话，3 秒内
# 对企微连做 3 次键鼠发送，正是触发风控掉登录的操作模式。
_consecutive_send_failures = 0

# 「落点不确定」和「链路不可用」要分开算（2026-11-24）：
# 键鼠链路正常、只是回车后消息落到了别的会话（搜索命中歧义/换账号残留），
# 说明输入框、前台、窗口都是好的，下一条消息会重新搜索定位。
# 之前这种也算进 _consecutive_send_failures，一次发错就把全局自动回复锁死
# （reception_ready 直接返回 auto_send_failed），累计到 2 还会误判成
# login_required 去推登录二维码——业务整体停摆，比个别会话发错更严重。
# 现在这类只把该会话 hold 住，不影响全局发送能力。
_POST_SUBMIT_UNVERIFIED = "已执行发送，但发送结果未确认，请核对实际落点"
_TARGET_RECEIPT_MISSING = "已执行发送，企微库未确认目标会话，请核对实际落点"
_AMBIGUOUS_OUTBOUND = "同一发送时段有多条新增出站，需核对实际落点"
_DUPLICATE_OUTBOUND = "同一发送时段有多个会话出现相同正文，需核对实际落点"
_TARGET_MISS_HINTS = (
    "回读发现消息落到其他会话", "未回读到目标会话中唯一的新消息",
    _POST_SUBMIT_UNVERIFIED, _TARGET_RECEIPT_MISSING, _AMBIGUOUS_OUTBOUND, _DUPLICATE_OUTBOUND,
)


def _is_target_miss(detail: str) -> bool:
    """落点不确定（不是链路坏了）。"""
    return any(hint in (detail or "") for hint in _TARGET_MISS_HINTS)

# ── 人工指令（4222 控制台主动发消息）────────────────────────────────────────
# 主循环里与自动回复串行执行（同一个线程），共享 _last_reply_at 冷却，
# 保证任意时刻只有一个键鼠发送者。轮询按时间戳判断，不额外起线程。
CLAIM_INTERVAL = 10.0
_last_claim_at = 0.0
# 指令泵自检日志节流：登录态下领不到刷新指令时，5 分钟记一行，
# 让「网页点了刷新、客户端到底有没有来领」这件事在日志里能查。
_last_pump_log_at = 0.0
_last_ghost_cleanup_at = 0.0
_last_ghost_cleanup_at = 0.0
# 泵入口探针节流（60 秒一行，pump_safely 用）
_last_pump_entry_at = 0.0
_last_receipt_retry_at = 0.0
RECEIPT_RETRY_INTERVAL = 10.0

# ── 上报与心跳 ───────────────────────────────────────────────────────────────
# 只做 HTTP，不产生任何键鼠事件。失败一律忽略，下一轮自然补。
REPORT_STATE = ROOT / ".report_state.json"   # 游标 + 上次成功的 device_code
# 已发过「加好友首句」的会话集合。放本地文件而不是只放内存：重启客户端很常见，
# 只放内存会在重启后把老客户当新好友重新打招呼（对方看到两条首句）。
GREET_STATE = ROOT / ".greeted.json"
GREET_STATE_LIMIT = 2000                     # 只留最近 N 个会话，文件不会无限长
REPORT_INTERVAL = 30.0                       # 心跳/上报间隔（按时间戳判断，不 sleep）
RECOVERY_REPLY_MAX_AGE = 3600
VERIFIED_OPENING_CARD_MAX_AGE = 24 * 3600
APPOINTMENT_RECOVERY_MAX_AGE = 2 * 3600
OPENING_RESTART_CARD_EVIDENCE_SECONDS = 90
_MAX_WECOM_SECONDS_TIMESTAMP = 32_503_680_000
REVIEWED_TITLE_RETRY_WINDOW = 15 * 60
# 合并等待上限（2026-11-29）：客户一直在打字时不能无限等，超过这个秒数就
# 按当前最新一条先回。只在 merge_delay>0 或「被更新消息覆盖」时生效。
MERGE_MAX_DEFER = 90.0
REPORT_MAX_MESSAGES = 50                     # 单次上报最多条数
REPORT_FIRST_WINDOW = 24 * 3600              # 首次没有游标时只补最近 24 小时

# 最近一次发送错误，随心跳上报（契约里截断 200 字）
_last_error = ""


def _llm_balance_exhausted() -> bool:
    """模型账号余额不足（DeepSeek 返回 402 Insufficient Balance）。

    这类失败和「发不出去」不同：客户端、企微、发送链路全都正常，是模型侧断供，
    消息会一直生成失败并变成 held。心跳里单独报 llm_balance，看板才能一眼看出
    是欠费而不是故障。`_last_error` 在下一次成功后会清空，充值并恢复对话后
    状态会自动转回 ready。
    """
    text = str(_last_error or "")
    return "402" in text and ("Insufficient" in text or "insufficient_balance" in text)


_RECIPIENT_PICKER_BLOCKED = "企微停在选人窗口，待回复已保留"
# 上一次"因掉线暂停发送"的日志时间，避免每轮刷屏
_last_block_log = 0.0
_last_contact_scan_error_at = 0.0

# ── 单条卡死上限（2026-12-08）──────────────────────────────────────────────
# 同一条来信反复尝试仍然发不出去（收件人核验、标题采集、桌面不可用、选人窗口
# 未关闭……）时，过去会一直留在队列里，每轮都重新占用一次发送窗口，后面的客户
# 排不上。客户在企微里等一分钟已经够久，超过就把这条标记成异常交人工，队列继续
# 处理下一个。恢复类任务（人工核对后的重试）不套用这个上限，避免把人工流程截断。
SEND_STALL_SECONDS = 60.0
SEND_STALL_MAX_FAILURES = 3
SEND_STALLED = "多次实际发送失败，已保留待核对"
_send_stall: dict[tuple[str, str, str], tuple[float, int, float]] = {}
# A picker seen before search paste did not submit anything. Yield only this
# opening once the shared desktop is usable; the durable item stays pending.
_OPENING_PICKER_RETRY_SECONDS = 60.0
_opening_picker_retry: dict[tuple[str, str], float | None] = {}


def _opening_picker_deferred_conversations(account: str, *, desktop_ready: bool = False) -> set[str]:
    if not account or not _opening_picker_retry:
        return set()
    now = monotonic()
    deferred = set()
    for key, retry_at in list(_opening_picker_retry.items()):
        owner, cid = key
        if owner != account or (retry_at is not None and retry_at <= now):
            _opening_picker_retry.pop(key)
            continue
        if retry_at is None and desktop_ready:
            _opening_picker_retry[key] = now + _OPENING_PICKER_RETRY_SECONDS
        deferred.add(cid)
    return deferred


def _record_failed_send(key: tuple[str, str, str], started: float) -> None:
    now = time.monotonic()
    duration, tries, _ = _send_stall.get(key, (0.0, 0, now))
    _send_stall[key] = (duration + max(0.0, now - started), tries + 1, now)

# ── 桥接心跳（Node 桥 4222，与主心跳同一周期、同一线程触发）──────────────────
# 桥只认 online/offline/scanning。映射要保守：只有确认 online 才报 online，
# hidden / login_required / not_running / unknown 一律 offline（宁可显示掉线）。
BRIDGE_STATE_MAP = {"online": "online"}


def map_bridge_state(wecom_state: str) -> str:
    return BRIDGE_STATE_MAP.get(wecom_state, "offline")

# 自检状态的中文说明，只用于日志
WECOM_STATE_TEXT = {
    "online": "正常",
    "login_required": "已退回登录页，需扫码",
    "not_running": "WXWork.exe 没在跑",
    "hidden": "窗口被隐藏，可能已被风控",
    "unknown": "探测不到窗口",
}

_user32 = ctypes.WinDLL("user32", use_last_error=True)
_user32.GetForegroundWindow.restype = wt.HWND
_user32.GetWindowThreadProcessId.argtypes = (wt.HWND, ctypes.POINTER(wt.DWORD))
_user32.GetClassNameW.argtypes = (wt.HWND, wt.LPWSTR, ctypes.c_int)


_PHONE_RE = re.compile(r"(?<!\d)(1[3-9]\d{9})(?!\d)")
_ID_RE = re.compile(r"(?<!\d)(\d{17}[\dXx])(?!\d)")
_SENSITIVE_FIELDS = {"content", "text", "reply_text", "preview", "reason", "error", "detail"}
_SCOPE_PREFIXES = (
    ("[心跳]", "heartbeat"),
    ("[桥接]", "bridge"),
    ("[上报]", "ingest"),
    ("[指令]", "manual"),
    ("[回执]", "manual"),
    ("[自检]", "wecom"),
    ("[媒体]", "media"),
    ("[远端配置]", "config"),
    ("[brain]", "flow"),
    ("[flow]", "flow"),
    ("[kb]", "flow"),
    ("[首句]", "flow"),
    ("[线索]", "leads"),
)


def _redact_text(text: str, limit: int | None = None) -> str:
    """日志里的客户内容先打码；limit 用于截断，避免整段回复落盘。"""
    out = _PHONE_RE.sub(lambda m: f"{m.group(1)[:3]}****{m.group(1)[-4:]}", text or "")
    out = _ID_RE.sub(lambda m: f"{m.group(1)[:4]}**********{m.group(1)[-4:]}", out)
    if limit is not None and len(out) > limit:
        return out[:limit] + f"…({len(out)}字)"
    return out


def _infer_level(msg: str) -> str:
    if "Traceback" in msg:
        return "error"
    if any(word in msg for word in ("异常", "失败", "错误", "冲突", "超时", "拒绝", "中止")):
        return "warning"
    return "info"


def _infer_scope(msg: str) -> str:
    for prefix, scope in _SCOPE_PREFIXES:
        if msg.startswith(prefix) or f" {prefix}" in msg:
            return scope
    return ""


def _rotate_log_locked() -> None:
    """调用方已持有 _log_lock；失败绝不抛，日志不能影响业务。"""
    try:
        for index in range(LOG_BACKUP_COUNT - 1, 0, -1):
            src = LOG_PATH.with_name(f"{LOG_PATH.name}.{index}")
            dst = LOG_PATH.with_name(f"{LOG_PATH.name}.{index + 1}")
            if src.exists():
                os.replace(src, dst)
        if LOG_PATH.exists():
            os.replace(LOG_PATH, LOG_PATH.with_name(f"{LOG_PATH.name}.1"))
    except OSError:
        pass


def log(msg: str, *, level: str | None = None, scope: str | None = None, **fields: object) -> None:
    """结构化运行日志：日期 + 级别 + 模块 + 关联字段；单文件轮转。

    `level/scope` 不传时按文案推断，保持现有 100+ 个调用点不用改。
    """
    message = _redact_text(str(msg))
    level = (level or _infer_level(message)).lower()
    scope = scope if scope is not None else _infer_scope(message)
    parts = [f"[{datetime.now().strftime('%Y-%m-%d %H:%M:%S')}]", f"[{level.upper()}]"]
    if scope:
        parts.append(f"[{scope}]")
    parts.append(message)
    for key, value in fields.items():
        if value is None or value == "":
            continue
        rendered = _redact_text(str(value), 200) if key in _SENSITIVE_FIELDS else str(value)
        parts.append(f"{key}={rendered}")
    text = " ".join(parts)

    # 直接落文件：客户端现在由 pythonw 无窗口启动（不再有 run.cmd 的 >> 重定向），
    # 只靠 stdout 的话日志会整个消失，出问题时没有任何现场可查。
    try:
        with _log_lock:
            LOG_DIR.mkdir(parents=True, exist_ok=True)
            if LOG_PATH.exists() and LOG_PATH.stat().st_size >= LOG_MAX_BYTES:
                _rotate_log_locked()
            with open(LOG_PATH, "a", encoding="utf-8", errors="replace") as fh:
                fh.write(text + "\n")
    except Exception:  # noqa: BLE001 日志写不进去也绝不能中断业务
        pass
    try:
        print(text, flush=True)
    except UnicodeEncodeError:
        # 模型回复带 emoji 时 GBK 控制台写不进去——2026-11-13 实测整个 drain
        # 循环被日志异常打断，机器静默半天。降级输出，日志绝不能中断业务
        enc = sys.stdout.encoding or "gbk"
        print(text.encode(enc, "replace").decode(enc, "replace"), flush=True)
    except Exception:  # noqa: BLE001 无控制台（pythonw）时 stdout 不可写，忽略
        pass


def wal_signature(data_dir: Path) -> tuple:
    sig = []
    for name in ("message.db", "message.db-wal", "session.db", "session.db-wal", "user.db", "user.db-wal"):
        p = data_dir / name
        try:
            st = p.stat()
            sig.append((name, st.st_mtime_ns, st.st_size))
        except OSError:
            sig.append((name, 0, 0))
    return tuple(sig)


def _group_source_stamp(store: Store) -> tuple | None:
    data_dir = getattr(store, "data_dir", None)
    if not isinstance(data_dir, Path):
        return None
    stamp = []
    for filename in ("session.db", "session.db-wal"):
        try:
            info = (data_dir / filename).stat()
            stamp.append((info.st_mtime_ns, info.st_size))
        except FileNotFoundError:
            if filename == "session.db":
                return None
            stamp.append(None)
        except OSError:
            return None
    return (data_dir, *stamp)


def refresh_store(store: Store) -> None:
    """Do not acknowledge a new signature while any database is still stale."""
    source_stamp = _group_source_stamp(store)
    store._group_source_stamp = None
    result = store.refresh()
    if isinstance(result, dict) and result.get("failed", 0):
        raise RuntimeError("企微数据库刷新未完成，保留原变化签名，下轮重试")
    if source_stamp == _group_source_stamp(store):
        store._group_source_stamp = source_stamp


def _group_conversations(store: Store, expected: tuple[str, str] | None = None) -> list[dict] | None:
    """Read the current account's local group conversations, or check a queued target."""
    stamp = _group_source_stamp(store)
    if stamp is None or stamp != getattr(store, "_group_source_stamp", None):
        return None
    conn = store._conn("session.db")
    if conn is None:
        return None
    with closing(conn):
        columns = {row[1] for row in conn.execute("PRAGMA table_info(conversation_table)")}
        remark = "TRIM(COALESCE(roomname_remark,''))" if "roomname_remark" in columns else "''"
        name = f"COALESCE(NULLIF({remark},''),TRIM(COALESCE(name,'')))"
        if expected is not None:
            conversation_id, label = expected
            key = _recipient_key(label)
            rows = conn.execute(f"SELECT id,{name},COALESCE(name,'') FROM conversation_table")
            matches = {(cid, shown) for cid, shown, base in rows
                       if key in (_recipient_key(shown), _recipient_key(base))}
            recipients = _recipient_names(store, allow_missing_remarks=True)
            if (matches == {expected} and recipients is not None
                    and key not in recipients[2] and stamp == _group_source_stamp(store)):
                return [{"conv_id": conversation_id, "name": label}]
            return []
        rows = conn.execute(
            f"SELECT id, {name} FROM conversation_table WHERE id GLOB 'R:*' AND LENGTH(id)>2 "
            "ORDER BY last_message_time DESC, id",
        )
        groups = [{"conv_id": str(row[0]), "name": row[1]} for row in rows if row[1]]
        return groups if stamp == _group_source_stamp(store) else None


def is_system_conv(conv_id: str, name: str = "") -> bool:
    if any(conv_id.startswith(p) for p in SYSTEM_PREFIXES):
        return True
    # 群聊（R: 前缀）不可能是官方服务号；群名里出现「企业微信招聘群」这类
    # 字样很常见，按名字拦会误杀正常群消息（2026-11-23 代码核对）。
    if conv_id.startswith("R:"):
        return False
    return any(n in (name or "") for n in SYSTEM_NAMES)


# 媒体消息在会话页上的占位标签。企微 5.0.x 实测：6 位置、29/41/104 图片、
# 101 视频/文件、31 链接、503 视频号、14/16 引用、1011 系统；旧版本是
# 3/13 图片、43 视频、48 位置、49 文件，一并保留。
# 与 collector._MEDIA_LABELS 必须一致（tests 里有断言），改一处要改两处。
_MEDIA_LABELS = {
    6: "[位置]",
    29: "[图片]",
    41: "[图片]",
    104: "[图片]",
    101: "[视频]",
    31: "[链接]",
    503: "[视频号]",
    14: "[引用]",
    16: "[引用]",
    1011: "[系统]",
    3: "[图片]",
    13: "[图片]",
    43: "[视频]",
    48: "[位置]",
    49: "[文件]",
}


def _media_label(content_type: object) -> str:
    """非文本消息的占位标签；认不出的类型统一记 [媒体]，绝不返回空串。"""
    raw = str(content_type or "")
    match = re.fullmatch(r"type(\d+)", raw)
    if match:
        return _MEDIA_LABELS.get(int(match.group(1)), "[媒体]")
    return "[媒体]"


# 入站非文本消息的可读提示。定位（48）是客户最常用的替代打字方式：
# 问「在哪里面试」时直接把当前位置甩过来。store 只对文本类型（2/573）提取
# 正文，这类消息的 in_text 恒为空，于是被当成「空系统事件」跳过——客户明明
# 发了东西，Agent 既不推进流程也不回话，界面上只剩「消息没有文本（type=48）」
# （2026-11-20 线上反馈）。
# 只映射语义明确的类型；加好友、撤回这类系统提示（type≈1011）不在表里，
# 仍旧按空事件跳过，不会突然开始回复系统消息。
_INBOUND_HINTS = {
    48: "客户发来一个定位，可能是在问面试地点或确认自己的位置。",
}


def _inbound_hint(item: dict) -> str:
    """取入站消息文本；已登记的非文本类型退化成可读提示，其余返回空串。"""
    text = str(item.get("in_text") or "").strip()
    if text:
        return text
    try:
        kind = int(item.get("in_type") or 0)
    except (TypeError, ValueError):
        return ""
    return _INBOUND_HINTS.get(kind, "")


_CONTACT_GREETING = re.compile(r"(?:我已经添加了你|我已添加你为好友|你已添加了我)(?:[，,]?现在(?:我们)?可以开始聊天了)?[。！!]?")


def _opening_needs_answer(hint: str) -> bool:
    """A welcome covers only greetings. Keep short questions and merged customer turns."""
    for line in hint.splitlines():
        text = line.strip()
        if not text or re.fullmatch(r"(?:你好|您好|哈喽|在吗)[啊呀嘛~～！!？?。\s]*", text):
            continue
        if _CONTACT_GREETING.fullmatch(text):
            continue
        if text == "[系统]" or re.fullmatch(r"\[?(?:机智|微笑|握手|抱拳|玫瑰|呲牙|愉快|憨笑|强|OK)\]", text):
            continue
        return True
    return False


def _decode_unreadable_text(raw: object, kind: int) -> str:
    """Recover short messages only from known text types and complete text fields."""
    if kind not in (0, 2, 573):
        return ""
    if isinstance(raw, str):
        value = raw
    else:
        if not isinstance(raw, (bytes, bytearray)) or len(raw) > 256:
            return ""
        value = _fragmented_outbound_text(raw, single=True)
        # Legacy plain text field. Require a complete field, never scan media bytes.
        if value is None:
            if len(raw) < 3 or raw[0] != 0x0A or raw[1] >= 0x80 or raw[1] != len(raw) - 2:
                return ""
            try:
                value = raw[2:].decode("utf-8")
            except UnicodeDecodeError:
                return ""
    # Keep control bytes visible to validation even at field boundaries.
    value = value.strip(" ")
    # Legacy single-field texts may contain just one letter, digit or question
    # mark. Accept complete printable fields only, never bytes from a media row.
    if value.isprintable() and 0 < len(value) <= 32:
        return value
    return value if re.fullmatch(
        r"[\U0001F170-\U0001FAFF\u2600-\u27BF][\U0001F170-\U0001FAFF\u2600-\u27BF\uFE0E\uFE0F\u200D ]{0,31}", value
    ) else ""


def _read_message_text(content: object, kind: int) -> str:
    """Read the same text for bridge reporting and reviewed reply recovery."""
    if kind not in (0, 2, 573):
        return ""
    text = _fragmented_outbound_text(content, single=True)
    if not text and kind in (2, 573):
        text = _pb_text(content)
    return text if text and text.strip() else _decode_unreadable_text(content, kind)


def _recover_inbound_text(connection, cid: str, message: dict) -> str:
    current = str(message.get("text") or "")
    kind = message.get("type")
    if kind not in (0, 2, 573) or not str(message.get("id") or "").isdigit():
        return current
    try:
        row = connection.execute(
            "SELECT content FROM message_table WHERE conversation_id=? AND message_id=? AND content_type=?",
            (cid, int(message["id"]), kind),
        ).fetchone()
        if row:
            complete = _fragmented_outbound_text(row[0], single=True)
            if complete and complete.strip() and not any(ord(c) < 32 and c not in "\n\r\t" for c in complete):
                return complete.strip()
            if not current.strip():
                return _decode_unreadable_text(row[0], kind)
    except (sqlite3.Error, OverflowError, AttributeError, TypeError):
        pass
    return current


# ── 企微状态自检（只读探测，绝不激活窗口）─────────────────────────────────────
def _wxwork_pids() -> set[int]:
    """进程探测：tasklist 查 WXWork.exe 的 pid。

    和 sender.py 用同一种写法（那边已验证可用）。纯查询，不碰窗口、不发输入事件。
    """
    try:
        out = subprocess.run(
            ["tasklist", "/FI", "IMAGENAME eq WXWork.exe", "/FO", "CSV", "/NH"],
            capture_output=True,
            text=True,
            encoding="gbk",
            errors="ignore",
            timeout=10,
            creationflags=_CREATE_NO_WINDOW,
        ).stdout
    except Exception:  # noqa: BLE001
        return set()
    pids: set[int] = set()
    for line in out.splitlines():
        parts = [p.strip().strip('"') for p in line.split(",")]
        if len(parts) > 1 and parts[1].isdigit():
            pids.add(int(parts[1]))
    return pids


def _wecom_windows(pids: set[int]) -> list[tuple[str, bool]]:
    """枚举这些 pid 下的企微窗口：[(类名, 是否可见)]。

    **只调用只读 API**：EnumWindows / GetWindowThreadProcessId / GetClassNameW /
    IsWindowVisible。不用 SetForegroundWindow、不用 ShowWindow——任何会让窗口
    状态变化的调用都不许出现在这里。
    """
    found: list[tuple[str, bool]] = []

    @ctypes.WINFUNCTYPE(wt.BOOL, wt.HWND, wt.LPARAM)
    def callback(hwnd, _lparam):
        pid = wt.DWORD()
        _user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
        if pid.value not in pids:
            return True
        buf = ctypes.create_unicode_buffer(128)
        _user32.GetClassNameW(hwnd, buf, 128)
        name = buf.value
        if name not in ("WeWorkWindow", "WeChatLogin"):
            return True
        found.append((name, bool(_user32.IsWindowVisible(hwnd))))
        return True

    try:
        _user32.EnumWindows(callback, 0)
    except Exception:  # noqa: BLE001
        return []
    return found


def detect_wecom_state() -> str:
    """返回 online / login_required / not_running / hidden / unknown。

    判定表见 docs/_contract/设备心跳与看板契约.md，不要自行加减分支。
    """
    try:
        pids = _wxwork_pids()
        if not pids:
            return "not_running"
        windows = _wecom_windows(pids)
        # 登录窗口优先级最高：主窗口还残留在后台但已退回登录页，也是掉线
        if any(cls == "WeChatLogin" for cls, _visible in windows):
            return "login_required"
        if any(cls == "WeWorkWindow" and visible for cls, visible in windows):
            return "online"
        if any(cls == "WeWorkWindow" for cls, _visible in windows):
            return "hidden"
        return "unknown"
    except Exception:  # noqa: BLE001
        return "unknown"


# ── 增量上报 / 心跳 ─────────────────────────────────────────────────────────
def _to_ts(value: object) -> int:
    """企微时间戳有的是秒有的是毫秒，统一成秒。"""
    try:
        ts = float(value)  # type: ignore[arg-type]
    except (TypeError, ValueError):
        return 0
    if ts <= 0:
        return 0
    while ts > _MAX_WECOM_SECONDS_TIMESTAMP:
        ts /= 1000
    return int(ts)


def _iso(ts: int) -> str | None:
    if not ts:
        return None
    try:
        return datetime.fromtimestamp(ts, tz=timezone.utc).isoformat()
    except (OSError, OverflowError, ValueError):
        return None


def _conv_kind(cid: str) -> str:
    if cid.startswith("R:"):
        return "group"      # 群聊也上报
    if cid.startswith("S:"):
        return "single"
    return "system"


def pending_count() -> int:
    """待发送条数（pending + failed），作为心跳的 queue_size。"""
    try:
        st = rlog.stats()
        return int(st.get("pending", 0)) + int(st.get("failed", 0)) + rlog.opening_card_pending_count()
    except Exception:  # noqa: BLE001
        return 0


def _read_client_commit() -> str:
    """当前安装的客户端 git 版本；读不到返回空串。

    心跳（RuntimeHeartbeat 和 _send_bridge 两条通道）和配置同步都要用。
    空串是合法值：开发环境或没装更新器的旧安装没有 .client-version.json。
    """
    try:
        data = json.loads((ROOT / ".client-version.json").read_text(encoding="utf-8-sig"))
        candidate = data.get("commit") if isinstance(data, dict) else None
        if isinstance(candidate, str) and re.fullmatch(r"[0-9a-fA-F]{40}", candidate):
            return candidate.lower()
    except (OSError, ValueError, TypeError):
        pass
    return ""


class RuntimeHeartbeat:
    """A bounded connection heartbeat driven by recent sender observations."""

    def __init__(self, bridge):
        self.bridge = bridge
        self.sample = ("unknown", "", "starting", time.monotonic(), None, "")
        self.last_error = ""
        self.queue_epoch = uuid4().hex
        self.queue_sequence = 0
        self.queue_supported = True
        self._stop = threading.Event()
        self._thread = threading.Thread(target=self._loop, daemon=True, name="bridge-heartbeat")

    def start(self):
        self._thread.start()

    def close(self):
        self._stop.set()

    def observe(self, wecom, account="", reason="starting", reporter=None, *, observed_account=""):
        tail = observed_account[-4:] if observed_account.isdigit() and len(observed_account) >= 4 else ""
        self.sample = (wecom, account, reason, time.monotonic(), reporter, tail)
        rlog.queue_context(account, self.queue_epoch)

    def sync_queue(self):
        _, account, _, observed, _, _ = self.sample
        if not account or not self.queue_supported:
            return
        try:
            self.queue_sequence += 1
            payload = {**rlog.queue_snapshot(account), "account_id": account, "epoch": self.queue_epoch,
                       "sequence": self.queue_sequence,
                       "observed_at": int((time.time() - max(0, time.monotonic() - observed)) * 1000),
                       "receipts": rlog.queue_receipts(account, self.queue_epoch)}
            path = f"/api/v1/bridge/devices/{quote(self.bridge.device_code, safe='')}/reply-queue/sync"
            response = self.bridge._request("POST", path, payload)
            for command in response.get("controls") or []:
                if isinstance(command, dict):
                    rlog.apply_queue_control(command, account, self.queue_epoch)
        except HTTPError as exc:
            if exc.code == 404:  # Older server: normal replies and heartbeat keep working.
                self.queue_supported = False
            else:
                log(f"[队列同步] HTTP {exc.code}，保留本地状态", level="warning")
        except Exception as exc:
            log(f"[队列同步] {type(exc).__name__}，保留本地状态", level="warning")

    def payload(self) -> dict:
        wecom, account, reason, observed, reporter, tail = self.sample
        if time.monotonic() - observed > 90:
            reason = "loop_stalled"
        if self.last_error == "authorization" and reason != "loop_stalled":
            reason = "authorization"
        queued = len(reporter._bridge_pending) if reporter is not None else 0
        quarantined = reporter._bridge_quarantined if reporter is not None else 0
        remaining = reporter._bridge_remaining if reporter is not None else 0
        sync = "error" if reporter is not None and (reporter._bridge_capture_error or quarantined) else "catching_up" if queued or remaining else "current"
        if reporter is None or (not reporter._bridge_sampled and not reporter._bridge_capture_error):
            sync = "unknown"
        bridge_state = "online" if wecom == "online" and account else "scanning" if wecom == "login_required" else "offline"
        return {"state": bridge_state, "account_id": account,
                # commit 让服务端知道这台机器装的是哪个版本，看板上直接能看；
                # 旧服务端忽略未知字段，不影响心跳。
                "commit": _read_client_commit(),
                "runtime": {"wecom_available": wecom == "online" and bool(account),
                            **({"observed_account_tail": tail} if tail and reason == "identity_conflict" else {}),
                            "reply_ready": reason == "ready", "reason": reason,
                            "sync": sync, "backlog": min(1_000_000, queued + remaining)}}

    def _loop(self):
        path = f"/api/v1/bridge/devices/{quote(self.bridge.device_code, safe='')}/heartbeat"
        next_heartbeat = 0.0
        while not self._stop.is_set():
            if time.monotonic() >= next_heartbeat:
                next_heartbeat = time.monotonic() + 15
                try:
                    self.bridge._request("POST", path, self.payload())
                    self.last_error = ""
                except HTTPError as exc:
                    self.last_error = "authorization" if exc.code in (401, 403) else "network"
                    log(f"[客户端状态] 心跳 HTTP {exc.code}", level="warning")
                except Exception as exc:  # Network loss must not stop the worker.
                    self.last_error = "network"
                    log(f"[客户端状态] 心跳失败：{type(exc).__name__}", level="warning")
            self.sync_queue()
            self._stop.wait(5)


class Reporter:
    """心跳 + 会话增量上报。

    线程分工（避免和 store.refresh 抢读写解密库）：
    - 主线程：按游标挑新增消息、构造 payload
    - 后台线程：发 HTTP、成功后推进游标、写 state 文件

    时序约束：
    - 每 `interval` 秒最多触发一次，按时间戳判断，不 sleep；
    - 上一批还没回来就跳过本轮，绝不排队堆积；
    - 任何异常只记日志，进程不退出，发送不受影响。
    """

    def __init__(
        self,
        api: agent_client.AgentClient,
        store: Store,
        state_path: Path = REPORT_STATE,
        *,
        interval: float = REPORT_INTERVAL,
        device_code: str = "",
        bridge: agent_client.BridgeClient | None = None,
        cfg: dict | None = None,
        remote_config: "remote_cfg.RemoteConfig | None" = None,
    ) -> None:
        self.api = api
        self.store = store
        self.state_path = state_path
        self.interval = interval
        # Node 桥接客户端（4222）；None 表示未配置，完全跳过桥接上报
        self.bridge = bridge
        # 远端配置热更：cfg 是主循环共享的同一份字典，改 interval/cooldown 即时生效
        self.cfg = cfg
        self.remote_config = remote_config
        self._lock = threading.Lock()
        self._thread: threading.Thread | None = None
        self._last_at = 0.0
        self.runtime_heartbeat = None

        self._state = self._load()
        # device_code 来源优先级：显式传入 > state 里上次成功的值 > client 上已配置的值。
        # 显式传入的那一层由 main() 从 --device-code / 环境变量 / config.json 收上来。
        self.device_code = (
            device_code
            or self._state.get("device_code")
            or getattr(api, "device_code", "")
            or ""
        ).strip()
        if self.api is not None:
            self.api.device_code = self.device_code
        self._cursor: dict[str, int] = {
            str(k): int(v) for k, v in (self._state.get("cursor") or {}).items()
        }
        self._bridge_pending: dict[str, dict] = dict(self._state.get("bridge_pending") or {})
        self._bridge_pages = dict(self._state.get("bridge_pages") or {})
        self._bridge_remaining = 0
        self._bridge_capture_error = False
        self._bridge_sampled = False
        self._bridge_account = ""
        self._bridge_paged = False
        self._bridge_quarantined = 0
        self._favorite_last = 0.0
        # 首次没有游标时，只把最近 24 小时当作"新增"，避免把历史全灌一遍
        self._baseline = int(self._state.get("baseline_ts") or 0) or int(
            time.time() - REPORT_FIRST_WINDOW
        )

    # ---------- state 文件 ----------
    def _load(self) -> dict:
        try:
            data = json.loads(self.state_path.read_text(encoding="utf-8"))
            return data if isinstance(data, dict) else {}
        except (OSError, ValueError):
            return {}

    def _save(self) -> bool:
        with self._lock:
            data = {
                "device_code": self.device_code,
                "cursor": dict(self._cursor),
                "bridge_pending": dict(self._bridge_pending),
                "bridge_pages": dict(self._bridge_pages),
                "baseline_ts": self._baseline,
                "last_report_at": datetime.now(timezone.utc).isoformat(),
            }
        tmp = self.state_path.with_suffix(self.state_path.suffix + ".tmp")
        try:
            tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
            tmp.replace(self.state_path)
            return True
        except OSError as exc:
            log(f"[上报] 游标写盘失败（忽略）：{exc}")
            return False

    # ---------- 对外入口 ----------
    def tick(self, wecom_state: str, queue_size: int, *, force: bool = False) -> None:
        """主线程每轮调用；到点才真正发，立刻返回。"""
        now = time.time()
        if not force and now - self._last_at < self.interval:
            return
        if self._thread is not None and self._thread.is_alive():
            return  # 上一批还没回来，本轮跳过
        self._last_at = now
        batch = self._collect() if self.api is not None else {"messages": []}
        if self.bridge is not None and self.bridge.enabled:
            self._bridge_paged = True
            batch["bridge_paged"] = True
            try:
                self._bridge_account = str(self.store.self_id() or "")
                active = [item for item in self._bridge_pending.values()
                          if item.get("destination") == self._bridge_destination()]
                current_queued = sum(item.get("account") == self._bridge_account for item in active)
                self._bridge_quarantined = len(active) - current_queued
                if current_queued < 500:
                    # Store.refresh replaces the decrypted files in place. Read
                    # them on the sender thread, then hand the page to HTTP.
                    batch["bridge_page"] = self._collect_bridge_page()
            except Exception as exc:
                self._bridge_capture_error = True
                log(f"[桥接] 读取消息快照失败：{type(exc).__name__}", level="warning")
            if wecom_state == "online" and self._bridge_account not in ("", "unknown"):
                try:
                    groups = _group_conversations(self.store)
                    if groups is not None and self.store.self_id() == self._bridge_account:
                        batch["group_snapshot"] = (self._bridge_account, groups)
                except Exception as exc:
                    log(f"[群聊] 无法读取会话列表：{type(exc).__name__}", level="warning")
            if time.time() - self._favorite_last >= 300:
                self._favorite_last = time.time()
                try:
                    snapshot_id, complete, favorites = favorite_sync.collect(self.store)
                    if snapshot_id:
                        sync_items = []
                        for item in favorites:
                            raw = dict(item)
                            card_b64 = raw.pop("data_base64", "")
                            if card_b64:
                                try:
                                    card = self.bridge.upload_location_card(card_b64, self._bridge_account, str(raw.get("favorite_id") or ""))
                                    raw["location_card_sha"] = str(card.get("sha256") or "")
                                except Exception as exc:
                                    log(f"[收藏] 位置卡上报失败（保留元数据）：{type(exc).__name__}", level="warning")
                            sync_items.append(raw)
                        batch["favorite_sync"] = {"account_id": self._bridge_account, "snapshot_id": snapshot_id,
                                                   "complete": complete, "items": sync_items}
                except Exception as exc:
                    log(f"[收藏] 读取失败（不清理服务端收藏）：{type(exc).__name__}", level="warning")
        heartbeat = {
            "wecom_state": wecom_state,
            "queue_size": int(queue_size),
            "last_error": _last_error,
        }
        self._thread = threading.Thread(
            target=self._run, args=(heartbeat, batch), name="reporter", daemon=True
        )
        self._thread.start()

    def wait(self, timeout: float = 20.0) -> None:
        """--once 模式用：等后台那一批发完再退出进程。"""
        t = self._thread
        if t is not None:
            t.join(timeout)

    # ---------- 采集（主线程） ----------
    def _collect(self) -> dict:
        batch = {
            "account_uid": self.store.self_id() or "unknown",
            "account_name": "企业微信(本机)",
            "conversations": [],
            "messages": [],
        }
        try:
            rows = self.store.recent(limit=200)
        except Exception as exc:  # noqa: BLE001
            log(f"[上报] 读本地库失败（忽略）：{type(exc).__name__}: {exc}")
            return batch

        with self._lock:
            cursor = dict(self._cursor)

        fresh: list[dict] = []
        for m in rows:
            cid = m.get("conv_id") or ""
            if not cid:
                continue
            try:
                mid = int(m.get("id") or 0)
            except (TypeError, ValueError):
                continue
            if mid and mid <= cursor.get(cid, 0):
                continue
            ts = _to_ts(m.get("time"))
            # 没有游标的会话（首次运行/新会话）：太老的不要
            if cid not in cursor and ts and ts < self._baseline:
                continue
            fresh.append(m)

        fresh.sort(key=lambda x: (_to_ts(x.get("time")), int(x.get("id") or 0)))
        fresh = fresh[:REPORT_MAX_MESSAGES]

        convs: dict[str, dict] = {}
        inbound_pool: list[dict] = []
        for m in rows:
            if m.get("is_self") or not (m.get("text") or "").strip():
                continue
            inbound_pool.append({
                "external_conversation_id": m.get("conv_id") or "",
                "external_msgid": str(m.get("id") or ""),
                "direction": "inbound",
                "content": m.get("text") or "",
                "sent_at": _to_ts(m.get("time")),
            })
        for m in fresh:
            cid = m["conv_id"]
            ts = _to_ts(m.get("time"))
            item = convs.get(cid)
            if item is None:
                convs[cid] = {
                    "external_id": cid,
                    "name": m.get("conv_name") or "",
                    "kind": _conv_kind(cid),
                    "last_message_at": _iso(ts),
                }
            elif ts and (not item["last_message_at"] or _iso(ts) > item["last_message_at"]):
                item["last_message_at"] = _iso(ts)
            batch["messages"].append(
                {
                    "external_conversation_id": cid,
                    "external_msgid": str(m.get("id") or ""),
                    "direction": m.get("direction") or ("outbound" if m.get("is_self") else "inbound"),
                    "content": (m.get("text") or "")[:20000],
                    "content_type": "text" if m.get("is_text") else f"type{m.get('type') or 0}",
                    "sent_at": _iso(ts),
                }
            )
        # 防御层：方向判错时客户原话会以 outbound 上报（历史 bug），这里按内容兜一层。
        kept, echoes = echo_guard.filter_echo_messages(batch["messages"], pool=inbound_pool)
        if echoes:
            self._drop_echoes(echoes)
            batch["messages"] = kept
        batch["conversations"] = list(convs.values())
        return batch

    def _collect_bridge_page(self) -> dict:
        account = str(self.store.self_id() or "")
        if not account or account == "unknown":
            raise RuntimeError("企微账号未确认")
        self._bridge_account = account
        scope = json.dumps([*self._bridge_destination(), account], ensure_ascii=False)
        with self._lock:
            checkpoint = self._bridge_pages.get(scope)
        # Legacy report state kept only a recent window and per-conversation
        # high watermarks. Replay from its known baseline once; server event
        # IDs make that replay safe even if the old window had holes.
        after = checkpoint if checkpoint is not None else (0, "")
        connection = self.store._conn("message.db")
        if connection is None:
            raise RuntimeError("企微消息快照尚不可读")
        try:
            rows = connection.execute(
                """SELECT message_id,conversation_id,send_time,sender_id,content_type,content
                   FROM message_table WHERE (message_id,conversation_id)>(?,?)
                   AND (send_time>=? AND send_time<32503680000 OR send_time>=?)
                   ORDER BY message_id,conversation_id LIMIT ?""",
                (*after, self._baseline, self._baseline * 1000, REPORT_MAX_MESSAGES),
            ).fetchall()
            if rows:
                tail = tuple(rows[-1])[:2]
                remaining = connection.execute(
                    "SELECT COUNT(*) FROM message_table WHERE (message_id,conversation_id)>(?,?) AND (send_time>=? AND send_time<32503680000 OR send_time>=?)",
                    (*tail, self._baseline, self._baseline * 1000),
                ).fetchone()[0]
            else:
                tail = after
                remaining = 0
        finally:
            connection.close()

        names = {str(row["id"]): str(row["name"] or "") for row in self.store.sessions(limit=10000)}
        conversations = []
        messages = []
        for message_id, cid, stamp, sender, kind, content in rows:
            if not cid or message_id is None or is_system_conv(cid, names.get(cid, "")):
                continue
            text = _read_message_text(content, kind)
            direction = direction_of(str(sender), account, cid)
            conversations.append({"external_id": cid, "name": names.get(cid, "")})
            messages.append({
                "external_conversation_id": cid, "external_msgid": str(message_id),
                "direction": direction, "content": (text or "")[:20000],
                "content_type": "text" if text else f"type{kind or 0}", "sent_at": _iso(_to_ts(stamp)),
            })
        return {"messages": messages, "conversations": conversations,
                "bridge_checkpoint": (scope, tail), "bridge_remaining": remaining}

    def _drop_echoes(self, echoes: list[tuple[dict, dict, float]]) -> None:
        """丢弃回声并把游标推过去，避免同一条消息每轮被反复挑出来刷日志。"""
        with self._lock:
            for item, matched, score in echoes:
                try:
                    mid = int(item.get("external_msgid") or 0)
                except (TypeError, ValueError):
                    mid = 0
                cid = item.get("external_conversation_id") or ""
                if mid > self._cursor.get(cid, 0):
                    self._cursor[cid] = mid
        for item, matched, score in echoes:
            log(
                f"[回声] 疑似方向错乱已纠正 msgid={item.get('external_msgid')} "
                f"文本={(item.get('content') or '')[:20]!r} "
                f"会话={item.get('external_conversation_id')} "
                f"命中 inbound msgid={matched.get('external_msgid')} 相似度={score:.0%}（已丢弃 outbound）"
            )
        self._save()

    # ---------- 发送（后台线程） ----------
    def _run(self, heartbeat: dict, batch: dict) -> None:
        try:
            self._send_heartbeat(heartbeat)
        except Exception as exc:  # noqa: BLE001
            log(f"[心跳] 异常（忽略）：{agent_client.describe_error(exc)}")
        # 双通道：与主心跳同一处触发，不另起线程；任何桥接异常都不影响主心跳
        if self.runtime_heartbeat is None:
            try:
                self._send_bridge(heartbeat.get("wecom_state") or "unknown")
            except Exception as exc:  # noqa: BLE001
                log(f"[桥接] 异常（忽略）：{agent_client.describe_error(exc)}")
        try:
            self._send_config_sync()
        except Exception as exc:  # noqa: BLE001
            log(f"[配置同步] 摘要上报失败（忽略）：{type(exc).__name__}")
        if "group_snapshot" in batch:
            self._send_groups(*batch["group_snapshot"])
        favorite = batch.get("favorite_sync")
        if isinstance(favorite, dict):
            try:
                self.bridge.sync_location_favorites(
                    str(favorite.get("account_id") or ""), str(favorite.get("snapshot_id") or ""),
                    bool(favorite.get("complete")), list(favorite.get("items") or []),
                )
                log(f"[收藏] 已同步 {len(favorite.get('items') or [])} 条，完整={bool(favorite.get('complete'))}")
            except Exception as exc:
                log(f"[收藏] 同步失败（下轮重试）：{type(exc).__name__}", level="warning")
        # 远端配置：每个心跳周期比对一次 version，变了重拉并热更运行参数
        try:
            if self.remote_config is not None:
                self.remote_config.sync(self.cfg)
                # brain_mode 变了要重建 Brain：Brain 在启动时构造一次，
                # 只改 cfg["brain"]["mode"] 不会切换行为。
                if "brain_mode" in getattr(self.remote_config, "last_changed", []):
                    global _brain
                    _brain = build_brain(self.cfg, log)
                    log("[远端配置] 回复来源已切换，即时生效")
        except Exception as exc:  # noqa: BLE001
            log(f"[远端配置] 异常（忽略）：{agent_client.describe_error(exc)}")
        # Persist bridge work before the primary ingest can advance the shared cursor.
        try:
            if batch.get("bridge_paged"):
                page = batch.get("bridge_page")
                if page is not None:
                    self._bridge_capture_error = not self._queue_bridge_messages(page)
                    self._bridge_remaining = page["bridge_remaining"]
                    self._bridge_sampled = not self._bridge_capture_error
            elif not self._queue_bridge_messages(batch):
                return
        except Exception as exc:  # noqa: BLE001
            self._bridge_capture_error = True
            log(f"[桥接] pending persistence failed: {agent_client.describe_error(exc)}")
        try:
            self._send_ingest(batch)
        except Exception as exc:  # noqa: BLE001
            log(f"[上报] 异常（忽略）：{agent_client.describe_error(exc)}")
        try:
            self._send_bridge_messages()
            _publish_recipient_reports(self.bridge)
        except Exception as exc:  # noqa: BLE001
            log(f"[桥接] messages 异常（忽略）：{agent_client.describe_error(exc)}")

    def _send_heartbeat(self, heartbeat: dict) -> None:
        if self.api is None:
            return  # 服务端客户端未配置（纯桥接模式），桥接心跳由 _send_bridge 负责
        if not self.device_code:
            log("[心跳] 跳过：没有 device_code（config.json 加 device_code 或设 AGENT_DEVICE_CODE）")
            return
        try:
            res = self.api.heartbeat(**heartbeat)
            log(
                f"[心跳] {self.device_code} wecom_state={heartbeat['wecom_state']} "
                f"待发 {heartbeat['queue_size']} → ok={res.get('ok')}"
            )
            self._state["device_code"] = self.device_code
            self._save()
        except Exception as exc:  # noqa: BLE001
            log(f"[心跳] 失败（忽略，下轮自然补）：{agent_client.describe_error(exc)}")

    @staticmethod
    def _client_commit() -> str:
        """当前安装的客户端 git 版本；与 RuntimeHeartbeat 共用同一份读取逻辑。"""
        return _read_client_commit()

    def _send_config_sync(self) -> None:
        """Background only: refresh and report configuration identity, not sessions."""
        brain = _brain
        if brain is None or not hasattr(brain, "report_config_sync"):
            return
        brain.report_config_sync(self._client_commit())

    def _send_bridge(self, wecom_state: str) -> None:
        """向 Node 桥接（4222）报设备心跳。

        健壮性红线：未配置 → 完全跳过；请求失败 → 打一行日志继续跑，
        绝不影响主心跳和主循环。
        """
        bridge = self.bridge
        if bridge is None or not bridge.enabled:
            return  # 未配置桥接（启动时已打一行日志说明）
        state = map_bridge_state(wecom_state)
        try:
            account_id = self.store.self_id() or ""
        except Exception:  # noqa: BLE001
            account_id = ""
        try:
            bridge.heartbeat(state, account_id=account_id, commit=self._client_commit())
            log(f"[桥接] {self.device_code} → {state} ok=True")
        except Exception as exc:  # noqa: BLE001
            log(f"[桥接] 失败（忽略，不影响主心跳）：{agent_client.describe_error(exc)}")

    def _send_groups(self, account_id: str, groups: list[dict]) -> None:
        """Report a successful read, including a real empty result for the current account."""
        bridge = self.bridge
        if bridge is None or not bridge.enabled:
            return
        try:
            code = quote(bridge.device_code, safe="")
            result = bridge._request("POST", f"/api/v1/bridge/devices/{code}/groups", {
                "account_id": account_id, "complete": True, "groups": groups,
            })
            log(f"[群聊] 已上报 {result.get('count', len(groups))} 个群聊")
        except Exception as exc:  # noqa: BLE001
            log(f"[群聊] 上报失败（忽略，下轮再报）：{agent_client.describe_error(exc)}")

    def _bridge_destination(self) -> list[str]:
        return [getattr(self.bridge, "base_url", ""), getattr(self.bridge, "device_code", self.device_code)]

    def _queue_bridge_messages(self, batch: dict) -> bool:
        """Stage both directions durably, independently of the primary cursor."""
        bridge = self.bridge
        if bridge is None or not bridge.enabled:
            return True
        names = {
            c.get("external_id"): (c.get("name") or "")
            for c in (batch.get("conversations") or [])
        }
        destination = self._bridge_destination()
        checkpoint = batch.get("bridge_checkpoint")
        if checkpoint:
            with self._lock:
                previous_queue = dict(self._bridge_pending)
        for m in batch.get("messages") or []:
            direction = m.get("direction")
            if direction not in ("inbound", "outbound"):
                continue
            cid = (m.get("external_conversation_id") or "").strip()
            msg_id = str(m.get("external_msgid") or "").strip()
            text = (m.get("content") or "").strip()
            # 媒体消息（图片/视频/文件/位置）本来没有文本。以前「没文本就跳过」
            # 把它们整条丢掉：图确实发出去了，网页会话页却一条记录都没有，
            # 运营以为没发（2026-11-15 线上实测点④）。这里给一个占位标签再上报，
            # 4222 的接口要求 content 非空，占位符正好满足契约。
            # 只给「确实是媒体类型」的补标签：content_type 为空或 text 的
            # 空正文仍旧跳过——那是脏数据，没东西可展示。
            if not text and re.fullmatch(r"type\d+", str(m.get("content_type") or "")):
                text = _media_label(m.get("content_type"))
            if not cid or not msg_id or not text:
                continue
            name = names.get(cid, "")
            if is_system_conv(cid, name):
                continue  # 系统/官方会话不进 4222 会话页
            event_id = f"{cid}:{msg_id}"
            key = json.dumps([*destination, *([self._bridge_account] if checkpoint else []), event_id], ensure_ascii=False)
            with self._lock:
                staged = self._bridge_pending.get(key)
                if staged is not None and staged.get("direction") != direction:
                    # 同一条消息只有一个真实方向；队列里留着旧方向就会在原时间点
                    # 多出一条反向气泡（4222 的唯一索引是 source_event_id+direction）
                    log(f"[桥接] {event_id} 方向 {staged.get('direction')}→{direction}，以本次为准")
                    staged = None
                if staged is None:
                    self._bridge_pending[key] = {
                        "destination": destination,
                        "account": self._bridge_account if checkpoint else "",
                        "direction": direction,
                        "event": {"event_id": event_id, "contact_id": cid, "content": text,
                                  "nickname": name, "sent_at": m.get("sent_at") or ""},
                    }
        if not checkpoint:
            return self._save() if self._bridge_pending else True
        scope, cursor = checkpoint
        with self._lock:
            previous = self._bridge_pages.get(scope)
            if previous == list(cursor) and previous_queue == self._bridge_pending:
                return True
            self._bridge_pages[scope] = list(cursor)
        if self._save():
            return True
        with self._lock:
            self._bridge_pending = previous_queue
            if previous is None:
                self._bridge_pages.pop(scope, None)
            else:
                self._bridge_pages[scope] = previous
        return False

    def _advance_cursor_locked(self, event: dict) -> None:
        """按已成功上报的事件推进会话游标（调用方必须已持 self._lock）。

        event_id 形如 "<conv_id>:<msg_id>"，conv_id 自己也带冒号
        （S:1688..._7881...），所以只能从右边切一次。
        """
        cid = str(event.get("contact_id") or "")
        if not cid:
            return
        try:
            mid = int(str(event.get("event_id") or "").rsplit(":", 1)[-1])
        except (TypeError, ValueError):
            return
        if mid > self._cursor.get(cid, 0):
            self._cursor[cid] = mid

    def _send_bridge_messages(self) -> None:
        """Retry pending records; the bridge deduplicates stable event IDs."""
        bridge = self.bridge
        if bridge is None or not bridge.enabled:
            return
        destination = self._bridge_destination()
        with self._lock:
            pending = [
                (key, item.get("direction", "inbound"), item["event"]) for key, item in self._bridge_pending.items()
                if item["destination"] == destination and (item.get("account") == self._bridge_account if self._bridge_paged else not item.get("account") or item["account"] == self._bridge_account)
            ]
        if not pending:
            return
        batch = pending[:REPORT_MAX_MESSAGES]
        sent = 0
        for key, direction, event in batch:
            try:
                bridge._request("POST", f"/api/v1/bridge/devices/{quote(bridge.device_code, safe='')}/{direction}", event)
                with self._lock:
                    self._bridge_pending.pop(key, None)
                    # 桥接上报成功也要推进游标。以前只有 _send_ingest 成功才推进，
                    # 而云端机器没配 server/device_token（api=None），那条路从不执行，
                    # 游标就永远停在旧值：_collect 每轮都挑出同一批「最早」的消息，
                    # 正序截断 50 条后，新消息永远排不进去——网页端于是一直看不到
                    # 新对话（2026-11-19 实测：15:52 之后的消息一条都没到 4222）。
                    self._advance_cursor_locked(event)
                self._save()
                sent += 1
            except Exception as exc:  # noqa: BLE001
                desc = agent_client.describe_error(exc)
                # 服务器返回 502 且 status=processed：消息本身已入库，只是
                # 自动回复投递失败（指令已终态）。这种重试永远不会成功，
                # 留在队首还会堵住后面的消息（2026-11-11 实测）→ 直接放弃。
                # 图片等媒体消息：发送本体已凭人工指令回执入库，观察上报
                # 与回执内容判定不一致（图片消息无文本）会永远 409 → 放弃
                if "conflicts with command receipt" in desc:
                    with self._lock:
                        self._bridge_pending.pop(key, None)
                    self._save()
                    log(f"[桥接] {direction} {event['event_id']} 与指令回执冲突（媒体消息），放弃重试")
                    continue
                # 服务器返回 502 且 status=processed：消息本身已入库，只是
                # 自动回复投递失败（指令已终态）。这种重试永远不会成功 → 直接放弃。
                if "reply_status" in desc and ("Device delivery failed" in desc or '"failed"' in desc):
                    with self._lock:
                        self._bridge_pending.pop(key, None)
                    self._save()
                    log(f"[桥接] {direction} {event['event_id']} 服务器已处理但自动回复投递失败，放弃重试")
                    continue
                log(f"[桥接] {direction} {event['event_id']} 失败（忽略）：{desc}; retry next cycle")
                status = exc.code if isinstance(exc, HTTPError) else None
                if self._bridge_paged and (isinstance(exc, (TimeoutError, OSError)) and status is None
                        or status in (401, 403, 408, 429) or (status is not None and status >= 500)):
                    break  # Connectivity, authorization or server outage affects the whole batch.
                if self._bridge_paged:
                    with self._lock:
                        failed = self._bridge_pending.pop(key, None)
                        if failed is not None:
                            self._bridge_pending[key] = failed
                continue
        if sent:
            log(f"[桥接] messages 上报 {sent} 条")

    def _send_ingest(self, batch: dict) -> None:
        messages = batch.get("messages") or []
        if not messages:
            log("[上报] 无新增消息")
            return
        if self.api is None:
            # 纯桥接模式：消息走 _send_bridge_messages 进 4222，不走服务端 ingest
            return
        try:
            res = self.api.ingest(batch)
        except Exception as exc:  # noqa: BLE001
            # 不重试、不推进游标：下一轮会原样再挑出来
            log(f"[上报] {len(messages)} 条失败（忽略，下轮自然补）：{agent_client.describe_error(exc)}")
            return
        log(
            f"[上报] 新消息 {len(messages)} 条 / 会话 {len(batch.get('conversations') or [])} 个 → "
            f"新建会话 {res.get('conversations_created')} 消息 {res.get('messages_created')} "
            f"跳过 {res.get('messages_skipped')}"
        )
        # 只有上报成功才推进游标
        with self._lock:
            for m in messages:
                cid = m["external_conversation_id"]
                try:
                    mid = int(m["external_msgid"])
                except (TypeError, ValueError):
                    continue
                if mid > self._cursor.get(cid, 0):
                    self._cursor[cid] = mid
        self._save()


def resolve_device_code(cfg: dict) -> str:
    """device_code 从哪来：命令行/配置文件 > 环境变量 > state 缓存。

    cfg["device_code"] 由 main() 填（--device-code 优先，其次 config.json）。
    最后一级在 Reporter 里兜底：上次心跳成功过就记住了。
    """
    return (
        (cfg.get("device_code") or "").strip()
        or os.environ.get("AGENT_DEVICE_CODE", "").strip()
    )


def match_target(m: dict, target: str) -> bool:
    """自动接待只认私聊。群消息同步和报名名单指令各走自己的通道。"""
    name = m.get("conv_name") or ""
    cid = m.get("conv_id") or ""
    if _conv_kind(cid) != "single" or is_system_conv(cid, name):
        return False
    return target == "all" or target in name or target in cid


def scan_added_contacts(store: Store, cfg: dict) -> int:
    """Welcome newly observed WeChat contacts without requiring inbound text.

    The first readable external-contact snapshot is baseline only.
    Explicit target mode retains its existing operator-selected welcome path.
    Never use the mixed corporate address book for unsolicited all-contact scans.
    """
    global _last_contact_scan_error_at
    target = str(cfg.get("target") or "all")
    try:
        self_id = str(store.self_id() or "")
        if self_id in ("", "unknown"):
            return 0
        sessions = {str(row.get("id") or "") for row in store.sessions(with_names=False)}
        search_contacts = store.contacts()
        contacts = search_contacts if target != "all" else {}
    except Exception as exc:  # noqa: BLE001 - 联系人读取失败不影响消息扫描
        log(f"[加好友] 联系人读取失败（忽略）：{type(exc).__name__}: {exc}", level="warning")
        return 0

    external = None
    con = None
    try:
        if not (Path(store.data_dir) / "user.db").is_file():
            raise RuntimeError("当前账号通讯录源文件不存在")
        con = store._conn("user.db")
        if con is None:
            raise RuntimeError("通讯录缓存不可用")
        # This is the same external WeChat table supported by Store.contacts().
        # A missing/unsupported table is not an authoritative empty snapshot.
        external = {str(row[0]): str(row[1] or "").strip() for row in con.execute(
            "SELECT wxid,name FROM wechat_contactV1 WHERE wxid IS NOT NULL",
        ) if str(row[0]) and str(row[0]) != self_id}
    except Exception as exc:  # explicit targets can still use their established path
        if target == "all":
            if time.monotonic() - _last_contact_scan_error_at >= 60:
                _last_contact_scan_error_at = time.monotonic()
                log(f"[加好友] 普通微信联系人读取失败，未更新基线：{type(exc).__name__}", level="warning")
            return 0
    finally:
        if con is not None:
            con.close()

    account_key = f"{Path(store.data_dir).resolve()}:{self_id}" if external is not None else ""
    observations = {}
    if external is not None:
        initialized, observations = rlog.observe_contacts(account_key, list(external))
        if initialized:
            log(f"[加好友] 已建立普通微信联系人基线（{len(external)} 人），不补发历史欢迎语", scope="flow")
        if target == "all":
            contacts = {contact_id: external[contact_id] for contact_id in observations if contact_id in external}

    # Dify deliberately owns its opening; don't leave empty Agent triggers to
    # be replayed when the operator later switches the account back to Agent.
    provider = getattr(_brain, "reply_provider", "agent")
    if provider not in ("agent", "dify"):
        # Brain starts without an acknowledged provider. Keep observations
        # pending until reply-mode sync establishes who owns the opening.
        return 0
    mode_status = getattr(_brain, "reply_mode_status", {})
    if isinstance(mode_status, dict) and mode_status.get("phase") in ("waiting", "applying"):
        return 0
    if provider == "dify":
        for contact_id in observations:
            rlog.resolve_contact_welcome(account_key, contact_id)
        return 0

    greeted = _load_greeted()
    name_ids: dict[str, set[str]] = {}
    for contact_id, name in {**search_contacts, **(external or {})}.items():
        normalized = str(name or "").strip().casefold()
        if normalized:
            name_ids.setdefault(normalized, set()).add(str(contact_id))
    added = 0
    recipient_names = None
    for contact_id, name in contacts.items():
        contact_id, name = str(contact_id or ""), str(name or "").strip()
        if not contact_id or contact_id == self_id:
            continue
        if is_system_conv("", name):
            if contact_id in observations:
                rlog.resolve_contact_welcome(account_key, contact_id)
            continue
        if not _recipient_search_signature(name) or len(name_ids.get(name.casefold(), ())) > 1:
            # New contacts without messages have no unread cursor. Only a unique
            # remark belonging to this exact external contact can disambiguate them.
            if target != "all":
                continue
            if recipient_names is None:
                recipient_names = _recipient_names(store, allow_missing_remarks=True)
            if not recipient_names or _recipient_account(store) != self_id:
                continue
            _, remarks, owners = recipient_names
            real, fallback = remarks.get(contact_id, ("", ""))
            name = real or fallback
            if not name or owners.get(_recipient_key(name)) != {contact_id}:
                continue
        # 已有会话直接沿用数据库中的真实 id；尚未产生消息的新单聊按当前
        # 企微版本的实际写法先用 S:<self>_<contact>，发送后仍会回读校验。
        candidates = [f"S:{self_id}_{contact_id}", f"S:{contact_id}_{self_id}"]
        ordered_id = next((value for value in candidates if value in sessions), candidates[0])
        candidate = {"conv_id": ordered_id, "conv_name": name}
        if not match_target(candidate, target):
            if contact_id in observations:
                rlog.resolve_contact_welcome(account_key, contact_id)
            continue
        # Different客户端版本可能把单聊成员顺序写反；已有会话优先沿用实际 id。
        conv_id = candidate["conv_id"]
        if is_system_conv(conv_id, name) or any(not _is_first_contact(value, greeted) for value in candidates):
            if contact_id in observations:
                rlog.resolve_contact_welcome(account_key, contact_id)
            continue
        trigger = {
            "id": f"contact-added:{conv_id}",
            "conv_id": conv_id,
            "conv_name": name,
            "text": "",
            "type": 1011,
            "time": int(observations.get(contact_id, time.time())),
        }
        registered = (rlog.resolve_contact_welcome(account_key, contact_id, trigger)
                      if contact_id in observations else rlog.record_incoming(trigger))
        if registered:
            added += 1
            log(f"[加好友] 发现目标联系人 {name}，登记欢迎流程", scope="flow")
    # Even with an explicit target, consume additions outside that scope so a
    # later scope expansion does not welcome a backlog of old contacts.
    if target != "all":
        for contact_id in observations:
            if not any(match_target(
                {"conv_id": cid, "conv_name": external.get(contact_id, "")}, target
            ) for cid in (f"S:{self_id}_{contact_id}", f"S:{contact_id}_{self_id}")):
                rlog.resolve_contact_welcome(account_key, contact_id)
    return added


def _direct_contact_names(store: Store) -> tuple[str, dict[str, str], dict[str, set[str]]]:
    try:
        account = _recipient_account(store)
        contacts = store.contacts() if account else {}
        if not isinstance(contacts, dict):
            return "", {}, {}
    except (OSError, sqlite3.Error, AttributeError):
        return "", {}, {}
    owners: dict[str, set[str]] = {}
    for contact_id, label in contacts.items():
        key = _recipient_key(str(label or ""))
        if key:
            owners.setdefault(key, set()).add(str(contact_id))
    return account, contacts, owners


def _name_from_direct_contact(cid: str, names: tuple[str, dict[str, str], dict[str, set[str]]]) -> str:
    account, contacts, owners = names
    other = _recipient_other(account, cid)
    name = str(contacts.get(other) or "").strip()
    return name if other and owners.get(_recipient_key(name)) == {other} else ""


def _conversation_peer_name(store: Store, cid: str) -> str:
    """取「这个会话」在企微本机库里的显示名，专供加密 peer id 使用。

    2026-12-08：企微新版本把部分外部联系人的 userid 换成加密串
    （`S:1688855456869329_ozynqs...`）。`store.contacts()` 按这个串查不到人，
    `_local_recipient_term()` 于是返回空串，开场在 `_sequence_block_reason()`
    就被 `_RECIPIENT_BLOCKED` 拦掉——线上 84 条 `contact-added:` 队列条目全卡在这里，
    表现是「加了好友、欢迎语一条没发、企微里看得见这个人、平台上什么都没有」。

    只在「peer 不是联系人表里的 id」时才走这条路，正常会话一次都不多查。
    落点安全仍由发送侧的 expect_id + 发后回读 message.db 兜底。
    """
    account = _recipient_account(store)
    other = _recipient_other(account, cid) if account else ""
    if not other:
        return ""
    try:
        contacts = store.contacts()
    except (OSError, sqlite3.Error, AttributeError):
        return ""
    if not isinstance(contacts, dict) or other in contacts:
        return ""
    try:
        for session in store.sessions():
            if str(session.get("id") or "") != cid:
                continue
            name = str(session.get("name") or "").strip()
            if name and name != cid:
                return name
    except (OSError, sqlite3.Error, AttributeError, TypeError):
        pass
    return ""


_JOB_SOURCE = re.compile(
    r"(?:我是从?|我在|从|在)?(?:boss(?:直聘)?|智联招聘|前程无忧|招聘平台)(?:上面?|里)?"
    r"(?:联系|沟通|聊|咨询|应聘|投递|看到)(?:过|了)?(?:的|你|你的|岗位|招聘信息)?", re.I | re.ASCII)


_SHORT_JOB_LINE = re.compile(r"(?:包住|包吃|包食宿|夜班|白班|长白班|普工|短期|临时工|暑假工|寒假工|工价|工资|上班|面试|地址|位置|还招)[吗呢么]?")


def _bubble_line(line: str) -> str:
    return line.strip().rstrip("？！。!?").rstrip()


def _short_job_pair(db, cid, peer, mid):
    rows = db.execute("""SELECT CAST(sender_id AS TEXT),message_id,content_type,content,send_time
        FROM message_table WHERE conversation_id=? AND content_type<>1011
        ORDER BY send_time DESC,message_id DESC LIMIT 2""", (cid,)).fetchall()
    if (len(rows) != 2 or str(rows[0][1]) != str(mid) or rows[0][4] - rows[1][4] > 180
            or any(row[0] != peer or row[2] not in (0, 2, 573) for row in rows)):
        return None
    pair = [_bubble_line(_read_message_text(row[3], row[2])) for row in reversed(rows)]
    if pair[0] != pair[1] and all(_SHORT_JOB_LINE.fullmatch(s) for s in pair):
        return pair
    return None


_JOB_QUESTION = re.compile(r"岗位|工种|兼职|普工|车间|坐着|站着|坐班|站班|上班|工资|工价|宿舍|工作|流水线")
_GENERATION_RETRY_REASON = "模型暂时不可用，复核原来信后重新生成一次"


def _job_question_clause(line):
    """Use a complete, searchable clause of a longer job question, without contact details."""
    if (not re.fullmatch(r"[\u4e00-\u9fff]+(?:[，,][\u4e00-\u9fff]+){1,3}", line)
            or len(line) > 60 or re.search(r"添加|聊天|我是|我叫|姓名|电话|手机|身份证|住址|微信|报名", line)
            or not _JOB_QUESTION.search(line)):
        return ""
    return max((part for part in re.split("[，,]", line) if 6 <= len(part) <= 18), key=len, default="")


def _inbound_search_anchor(store: Store, account: str, cid: str) -> tuple[str, str] | None:
    """A recent, distinctive incoming line. Never use a phone, a greeting or another chat's text."""
    peer = _recipient_other(account, cid)
    if not peer or _recipient_account(store) != account:
        return None
    try:
        database = store._conn("message.db")
        if database is None:
            return None
        with closing(database):
            rows = database.execute(
                """SELECT message_id,content_type,content FROM message_table
                   WHERE conversation_id=? AND CAST(sender_id AS TEXT)=? AND content_type IN (0,2,573)
                   ORDER BY send_time DESC,message_id DESC LIMIT 6""", (cid, peer),
            ).fetchall()
            for mid, kind, raw in rows:
                original = _bubble_line(_read_message_text(raw, kind))
                line = _job_question_clause(original) or original
                short = len(line) < 4
                if len(line) > 18 or (short and (not _SHORT_JOB_LINE.fullmatch(line)
                        or not _short_job_pair(database, cid, peer, mid))):
                    continue
                source = _JOB_SOURCE.fullmatch(line)
                if not source and (not re.fullmatch(r"(?:[你您]好[，,](?=请问))?[\u4e00-\u9fff]+(?:[/／、][\u4e00-\u9fff]+)*", line)
                        or (not short and len(re.findall(r"[\u4e00-\u9fff]", line)) < 4)
                        or re.search(r"添加|开始聊天|我是|姓名|电话|手机|身份证|住址|微信号", line)):
                    continue
                # Exclude even partial matches in other conversations, including groups and self sends.
                # Search is case insensitive for Latin brand names. Keep the
                # comparison binary so embedded NULs in the message do not truncate it.
                field = "lower(content)" if source else "content"
                matches = database.execute(
                    f"""SELECT conversation_id,message_id FROM message_table
                        WHERE instr(CAST({field} AS BLOB),?)>0 LIMIT 2""", (line.lower().encode("utf-8"),),
                ).fetchall()
                if len(matches) == 1 and tuple(matches[0]) == (cid, mid):
                    return str(mid), line
    except (AttributeError, TypeError, ValueError, OSError, sqlite3.Error):
        pass
    return None


def _attachment_recovery_anchor(store, account, cid, proof):
    """Rebuild a vetoed question or notice from the current account's exact latest exchange."""
    peer = _recipient_other(account, cid)
    if not peer or account != _recipient_account(store) or not isinstance(proof, dict):
        return None
    event, last = proof.get("event"), proof.get("last")
    if not all(isinstance(value, str) and value.isdigit() for value in (event, last)):
        return None
    outbound = proof.get("direction") == "outbound"
    if proof.get("direction") not in ("inbound", "outbound") or (not outbound and event != last):
        return None
    try:
        with closing(store._conn("message.db")) as db:
            rows = db.execute("""SELECT message_id,CAST(sender_id AS TEXT),send_time,content_type,content
                FROM message_table WHERE conversation_id=? AND content_type<>1011
                ORDER BY send_time DESC,message_id DESC LIMIT 2""", (cid,)).fetchall()
            if not rows or str(rows[0][0]) != last or rows[0][1] != peer:
                return None
            source = rows[-1] if outbound else rows[0]
            stamp = _to_ts(source[2])
            if (str(source[0]) != event or source[1] != (account if outbound else peer)
                    or not stamp or stamp != proof.get("stamp") or not 0 <= time.time() - stamp <= 7 * 86400):
                return None
            text = _read_message_text(source[4], source[3]).strip()
            if not text or sha256(text.encode()).hexdigest() != proof.get("digest"):
                return None
            acknowledgment = ""
            if outbound:
                acknowledgment = _bubble_line(_read_message_text(rows[0][4], rows[0][3]))
                if (not re.fullmatch(r"好的?|行|可以|收到|没问题", acknowledgment)
                        or not 0 <= _to_ts(rows[0][2]) - stamp <= 600
                        or not re.match(r"^面试(?:时间|安排)", text) or re.search(r"\d{5}|电话|姓名|手机", text)):
                    return None
                # Prefer a fragment spanning two clauses over a common arrival instruction.
                parts = re.split("[，,]", text)
                if len(parts) < 3:
                    return None
                term = text[max(0, len(parts[0]) - 7):len(parts[0]) + 11]
            else:
                term = _bubble_line(text)
            if not re.fullmatch(r"[\u4e00-\u9fff0-9，,]{6,18}", term) or re.search(r"\d{5}", term):
                return None
            hits = db.execute("""SELECT conversation_id,message_id FROM message_table
                WHERE instr(CAST(content AS BLOB),?)>0 OR instr(CAST(content AS BLOB),?)>0 LIMIT 2""",
                (term.replace(",", "，").encode(), term.replace("，", ",").encode())).fetchall()
            if len(hits) != 1 or hits[0][0] != cid or str(hits[0][1]) != event:
                return None
            return event, term, text, acknowledgment
    except (AttributeError, OSError, TypeError, ValueError, sqlite3.Error):
        return None


def _visible_recovery_exchange(anchor, visible):
    def normalized(text):
        return _bubble_line("".join(text.split())).replace("，", ",")
    lines = [normalized(line) for line in visible.splitlines() if line.strip()]
    source, ack = normalized(anchor[2]), anchor[3]
    joined = "".join(lines)
    return joined.count(source) == 1 and joined.endswith(source + ack)


def _registration_context(db, account, cid, phone, visible):
    """Match ordered, independent portions of the original chat after history navigation."""
    from difflib import SequenceMatcher

    lines = ["".join(line.split()) for line in visible.splitlines()]
    screen = "".join(lines)
    numbers = re.findall(r"(?<!\d)1[3-9]\d{9}(?!\d)", screen)
    if numbers and numbers != [phone]:
        return False
    rows = db.execute("""SELECT message_id,CAST(sender_id AS TEXT),content_type,content
        FROM message_table WHERE conversation_id=? AND content_type IN (0,2,573,6,48)
        ORDER BY send_time DESC,message_id DESC LIMIT 12 OFFSET 1""", (cid,)).fetchall()
    matches = []
    for index in reversed(range(len(rows))):
        mid, sender, kind, raw = rows[index]
        text = _read_message_text(raw, kind)
        if len(text) < 6 or len(text) > 500 or re.search(r"\d{8}", text):
            continue
        for span in SequenceMatcher(None, text, screen, autojunk=False).get_matching_blocks():
            fragment = text[span.a:span.a + span.size]
            if span.size < 6 or len(re.findall(r"[\u4e00-\u9fff]", fragment)) < 4:
                continue
            if (numbers and sender == account and span.b + span.size <= screen.index(phone)
                    and re.search("手机|电话|姓名", text)):
                return True
            hits = db.execute("""SELECT conversation_id,message_id FROM message_table
                WHERE instr(CAST(content AS BLOB),?)>0 LIMIT 2""", (fragment.encode(),)).fetchall()
            if len(hits) == 1 and tuple(hits[0]) == (cid, mid):
                # WeCom can scroll a previous question into view instead of
                # the searched one. Require its entire unique incoming bubble.
                if (index + 1 < len(rows) and sender == _recipient_other(account, cid)
                        and fragment == text and lines.count(text) == 1
                        and re.fullmatch(r"[\u4e00-\u9fff]{6,18}(?:吗|么|呢|嘛|呀)[?？]?", text)):
                    _, previous_sender, previous_kind, card = rows[index + 1]
                    if previous_sender == account and previous_kind in (6, 48) and isinstance(card, bytes):
                        above = lines[:lines.index(text)]
                        if any(word.encode() in card for line in above
                               for word in re.findall(r"[\u4e00-\u9fff]{4}", line)):
                            return True
                if any(end <= span.b and length + span.size >= 16 for end, length in matches):
                    return True
                matches.append((span.b + span.size, span.size))
    log("registration_context_unmatched", scope="send", unique_parts=len(matches), number_visible=bool(numbers))
    return False


def _registration_visible(store, account, cid, mid, visible):
    """After history navigation, compare the latest private registration locally only."""
    peer = _recipient_other(account, cid)
    if not peer or not str(mid).isdigit() or _recipient_account(store) != account:
        return False
    try:
        with closing(store._conn("message.db")) as db:
            row = db.execute("""SELECT message_id,CAST(sender_id AS TEXT),content_type,content
                FROM message_table WHERE conversation_id=? AND content_type<>1011
                ORDER BY send_time DESC,message_id DESC LIMIT 1""", (cid,)).fetchone()
            if not row or str(row[0]) != str(mid) or row[1] != peer:
                return False
            registration = "".join(_read_message_text(row[3], row[2]).split())
            match = re.fullmatch(r"[\u4e00-\u9fff]{2,5}[，,]?(1[3-9]\d{9})", registration)
            if not match or not visible:
                return False
            # A group copy cannot prove identity. A second private chat with the same
            # number makes this evidence ambiguous even when the names differ.
            hits = db.execute("""SELECT conversation_id,message_id FROM message_table
                WHERE conversation_id LIKE 'S:%' AND instr(CAST(content AS BLOB),?)>0 LIMIT 2""",
                (match[1].encode(),)).fetchall()
            if len(hits) != 1 or hits[0][0] != cid or str(hits[0][1]) != str(mid):
                return False
            copies = ["".join(line.split()) for line in visible.splitlines()].count(registration)
            if copies:
                return copies == 1
            return _registration_context(db, account, cid, match[1], visible)
    except (AttributeError, OSError, ValueError, TypeError, sqlite3.Error):
        return False


def _history_question_edges(term, line):
    """Two literal edges around one OCR error, possibly followed by an emoji."""
    core = re.sub(r"[^\w]{1,2}$", "", line)
    if len(core) not in (len(term), len(term) - 1):
        return None
    if core == term:
        return term, ""
    left = os.path.commonprefix([term, core])
    right = os.path.commonprefix([term[::-1], core[::-1]])[::-1]
    covered = len(left) + len(right)
    if not left or not right or covered < max(4, len(term) - 2) or covered >= len(core):
        return None
    old = term[len(left):-len(right)]
    new = core[len(left):-len(right)]
    if len(old) == 2 and new == old[::-1]:
        return None
    return left, right


def _unique_history_edges(db, cid, mid, left, right):
    # Check binary content across private chats, groups and quoted messages.
    # The OCR engine may collapse two adjacent glyphs into one.
    rows = db.execute("""SELECT conversation_id,message_id,CAST(content AS BLOB) FROM message_table
        WHERE instr(CAST(content AS BLOB),?) AND instr(CAST(content AS BLOB),?)""",
        (left.encode(), right.encode()))
    pattern = re.compile(re.escape(left) + r".{1,2}" + re.escape(right))
    seen = False
    for chat, record, raw in rows:
        if pattern.search(raw.decode("utf-8", errors="replace")):
            if chat != cid or record != mid:
                return False
            seen = True
    return seen


def _preceding_exchange_visible(store, cid, mid, term, lines):
    """History search can leave the matched bubble below the composer on a narrow screen."""
    from difflib import SequenceMatcher

    account = _recipient_account(store)
    peer = _recipient_other(account, cid)
    if not peer or not lines:
        return False
    try:
        with closing(store._conn("message.db")) as db:
            rows = db.execute("""SELECT message_id,CAST(sender_id AS TEXT),send_time,content_type,content
                FROM message_table WHERE conversation_id=? AND content_type<>1011
                AND (send_time,message_id) <= (SELECT send_time,message_id FROM message_table
                    WHERE conversation_id=? AND message_id=?)
                ORDER BY send_time DESC,message_id DESC LIMIT 3""", (cid, cid, mid)).fetchall()
            if len(rows) != 3 or [row[1] for row in rows] != [peer, account, peer]:
                return False
            anchor, reply, question = rows
            if (str(anchor[0]) != mid or anchor[2] - question[2] > 600
                    or any(row[3] not in (0, 2, 573) for row in rows)
                    or _bubble_line(_read_message_text(anchor[4], anchor[3])) != term):
                return False
            screen = "".join(lines[-16:])
            # Require a continuous suffix ending in the actual response. Check both
            # records for collisions including group chats, before using their order.
            for row, minimum in ((reply, 16), (question, 10)):
                source = _bubble_line(_read_message_text(row[4], row[3]))
                if not minimum <= len(source) <= 160 or re.search(r"\d{7}", source):
                    return False
                tail = screen[-len(source) - 2:]
                match = SequenceMatcher(None, source, tail, autojunk=False).find_longest_match()
                piece = source[match.a:match.a + match.size]
                if len(re.findall(r"[\u4e00-\u9fff]", piece)) < minimum:
                    return False
                hits = db.execute("""SELECT conversation_id,message_id FROM message_table
                    WHERE instr(CAST(content AS BLOB),?)>0 LIMIT 2""", (piece.encode(),)).fetchall()
                if len(hits) != 1 or tuple(hits[0]) != (cid, row[0]):
                    return False
                start = len(screen) - len(tail) + match.b - match.a
                if start < 0 or abs(len(screen) - start - len(source)) > 2:
                    return False
                if SequenceMatcher(None, source, screen[start:], autojunk=False).ratio() < 0.90:
                    return False
                screen = screen[:start]
            log("original_exchange_verified", scope="send", check="preceding_exchange")
            return True
    except (AttributeError, OSError, TypeError, ValueError, sqlite3.Error):
        return False


def _visible_history_pair(store, cid, mid, term, lines):
    """A clipped glyph alone proves nothing. Require two unique records from the same exchange."""
    from difflib import SequenceMatcher

    if not re.fullmatch(r"[\u4e00-\u9fff]{6,18}", term):
        return False
    candidates = []
    for index, line in enumerate(lines):
        same_width = len(line) == len(term) and sum(a != b for a, b in zip(term, line)) == 1
        trailing_glyph = len(line) == len(term) + 1 and line.startswith(term)
        if same_width or trailing_glyph:
            block = SequenceMatcher(None, term, line, autojunk=False).find_longest_match()
            if block.size >= 4:
                candidates.append((index, term[block.a:block.a + block.size], None))
                continue
        edges = _history_question_edges(term, line)
        if edges:
            candidates.append((index, term, edges))
    if not candidates and _preceding_exchange_visible(store, cid, mid, term, lines):
        return True
    if len(candidates) != 1:
        log("original_exchange_unmatched", scope="send", check="question", candidates=len(candidates),
            question_chars=len(term))
        return False
    index, question, edges = candidates[0]
    account = _recipient_account(store)
    peer = _recipient_other(account, cid)
    if not peer:
        return False
    try:
        with closing(store._conn("message.db")) as db:
            rows = db.execute("""SELECT message_id,CAST(sender_id AS TEXT),send_time,content_type,content
                FROM message_table WHERE conversation_id=? AND content_type<>1011
                AND (send_time,message_id) >= (SELECT send_time,message_id FROM message_table
                    WHERE conversation_id=? AND message_id=?)
                ORDER BY send_time,message_id LIMIT 2""", (cid, cid, mid)).fetchall()
            if len(rows) != 2:
                log("original_exchange_unmatched", scope="send", check="missing_reply")
                return False
            incoming, sent = rows
            if (str(incoming[0]) != mid or incoming[1] != peer or sent[1] != account
                    or _bubble_line(_read_message_text(incoming[4], incoming[3])) != term
                    or not 0 < _to_ts(sent[2]) - _to_ts(incoming[2]) <= 600):
                log("original_exchange_unmatched", scope="send", check="adjacent_records")
                return False
            # Only the immediate reply, with at most one intervening time label.
            following = lines[index + 1:index + 4]
            clock = re.fullmatch(r"(?:昨天|前天|今天)?(\d{1,2})[:：](\d{2})", following[0]) if following else None
            if clock:
                stamp = datetime.fromtimestamp(_to_ts(sent[2]))
                day = {"今天": 0, "昨天": 1, "前天": 2}.get(clock[0][:2])
                if edges and day is not None and (datetime.now().date() - stamp.date()).days != day:
                    return False
                if (stamp.hour, stamp.minute) != (int(clock[1]), int(clock[2])):
                    log("original_exchange_unmatched", scope="send", check="reply_time")
                    return False
                following = following[1:]
            answer = _read_message_text(sent[4], sent[3])
            if not following or not 10 <= len(answer) <= 500:
                log("original_exchange_unmatched", scope="send", check="reply_unavailable")
                return False
            screen = "".join(following[:2])
            comparison = SequenceMatcher(None, answer, screen, autojunk=False)
            match = comparison.find_longest_match()
            fragment = answer[match.a:match.a + match.size]
            proofs = [(question, incoming[0])]
            if edges:
                left, right = edges
                if right and not _unique_history_edges(db, cid, incoming[0], left, right):
                    log("original_exchange_unmatched", scope="send", check="question_collision")
                    return False
                # A split question needs a stronger answer. A common introductory
                # phrase can establish order, but only a long unique block proves identity.
                blocks = [b for b in comparison.get_matching_blocks() if b.size >= 6]
                if (not blocks or blocks[0].a > 4 or blocks[0].b > 4 or blocks[0].b >= len(following[0])
                        or abs(blocks[0].a - blocks[0].b) > 2):
                    log("original_exchange_unmatched", scope="send", check="reply_start")
                    return False
                parts = [answer[b.a:b.a + b.size] for b in blocks if abs(b.a - b.b) <= 2]
                longest = max(parts, key=len)
                if (len(re.findall(r"[\u4e00-\u9fff]", "".join(parts))) < 16
                        or len(re.findall(r"[\u4e00-\u9fff]", longest[:16])) < 10 or re.search(r"\d{7}", answer)):
                    log("original_exchange_unmatched", scope="send", check="reply_coverage")
                    return False
                proofs.append((longest[:16], sent[0]))
            elif (match.b >= len(following[0]) or match.a > 12
                    or len(re.findall(r"[\u4e00-\u9fff]", fragment)) < 10 or re.search(r"\d{7}", fragment)):
                log("original_exchange_unmatched", scope="send", check="reply_fragment",
                    clock_checked=bool(clock), reply_chars=match.size, starts_on_first=match.b < len(following[0]))
                return False
            else:
                proofs.append((fragment, sent[0]))
            for piece, expected in proofs:
                hits = db.execute("""SELECT conversation_id,message_id FROM message_table
                    WHERE instr(CAST(content AS BLOB),?)>0 LIMIT 2""", (piece.encode(),)).fetchall()
                if len(hits) != 1 or tuple(hits[0]) != (cid, expected):
                    log("original_exchange_unmatched", scope="send", check="uniqueness",
                        incoming=expected == incoming[0], hits=len(hits))
                    return False
            log("original_exchange_verified", scope="send", question_chars=len(question),
                reply_chars=len(fragment), clock_checked=bool(clock))
            return True
    except (AttributeError, OSError, OverflowError, TypeError, ValueError, sqlite3.Error):
        return False


_GREETING_QUESTION = re.compile(r"[你您]好[，,]请问[\u4e00-\u9fff]{4,}")


def _unique_question_body(store, cid, mid, term):
    """Require the complete question after the greeting to identify just this inbound."""
    try:
        with closing(store._conn("message.db")) as db:
            hits = db.execute("""SELECT conversation_id,message_id FROM message_table
                WHERE instr(CAST(content AS BLOB),?)>0 LIMIT 2""", (term[3:].encode(),)).fetchall()
        return len(hits) == 1 and tuple(hits[0]) == (cid, int(mid))
    except (AttributeError, OSError, TypeError, ValueError, sqlite3.Error):
        return False


def _visible_inbound_matches(store: Store, cid: str, anchor: tuple[str, str], visible: str) -> bool:
    """Match a whole bubble, or two exact list boundaries unique to the same original message."""
    mid, term = anchor
    lines = [_bubble_line("".join(line.split())) for line in visible.splitlines()]
    # The search snippet only navigates. Require the complete original question,
    # including the part after the comma, even when it wraps onto another line.
    if len(term) >= 6:
        try:
            with closing(store._conn("message.db")) as db:
                record = db.execute("""SELECT content,content_type FROM message_table
                    WHERE conversation_id=? AND message_id=?""", (cid, mid)).fetchone()
            if record:
                original = _bubble_line(_read_message_text(record[0], record[1]))
                if term != original and _job_question_clause(original) == term:
                    # The highlighted search result can split the punctuation
                    # into multiple OCR tokens. Keep every clause intact.
                    def clauses(value):
                        return re.split(r"[，,、]+", value)
                    expected = clauses(original)
                    return sum(clauses("".join(lines[i:i + count])) == expected
                               for i in range(len(lines)) for count in range(1, min(3, len(lines) - i) + 1)) == 1
        except (AttributeError, OSError, TypeError, ValueError, sqlite3.Error):
            return False
    if len(term) < 4:
        peer = _recipient_other(_recipient_account(store), cid)
        try:
            with closing(store._conn("message.db")) as db:
                pair = _short_job_pair(db, cid, peer, mid)
            return bool(pair and pair[-1] == term and lines.count(term) == 1
                        and any(lines[i:i + 2] == pair for i in range(len(lines) - 1)))
        except (AttributeError, OSError, TypeError, ValueError, sqlite3.Error):
            return False
    # The OCR engine can switch the width of a greeting comma. Check the
    # entire question independently of that glyph across all conversations.
    if _GREETING_QUESTION.fullmatch(term):
        matches = sum(line.replace("，", ",") == term.replace("，", ",") for line in lines)
        return matches == 1 and _unique_question_body(store, cid, mid, term)
    if term in lines or (_JOB_SOURCE.fullmatch(term) and any(line.lower() == term.lower() for line in lines)):
        return True
    # Windows OCR sometimes misreads one glyph inside a slash-separated list.
    # Require both complete outer fields on one line, and rule out every other
    # stored message containing both fields, including group chats and self sends.
    parts = re.split(r"[/／、]", term)
    if len(parts) < 3 or min(len(parts[0]), len(parts[-1])) < 2:
        return _visible_history_pair(store, cid, mid, term, lines)
    first, last = parts[0], parts[-1]
    if not any(len(line) == len(term) and line.startswith(term[:len(first) + 1])
               and line.endswith(term[-len(last) - 1:])
               and sum(a != b for a, b in zip(line, term)) == 1 for line in lines):
        return False
    try:
        with closing(store._conn("message.db")) as database:
            hits = database.execute(
                """SELECT conversation_id,message_id FROM message_table
                   WHERE instr(CAST(content AS BLOB),?)>0 AND instr(CAST(content AS BLOB),?)>0 LIMIT 2""",
                (first.encode(), last.encode()),
            ).fetchall()
        return len(hits) == 1 and hits[0][0] == cid and str(hits[0][1]) == mid
    except (AttributeError, OSError, sqlite3.Error):
        return False


def _recipient_search_choice(store: Store, cid: str, names=None, *, allow_session: bool = True,
                             allow_short: bool = True, allow_cursor_hint: bool = False) -> tuple[str, str, bool]:
    """Resolve a navigation hint from the intended peer, never from another contact."""
    peer = _recipient_other(_recipient_account(store), cid)
    if not peer:
        return "", "", False
    if names is None:
        names = _recipient_names(store, allow_missing_remarks=True)
    if names is None:
        return "", "", False
    primary, report = _resolve_recipient(store, cid, None, names)
    if report == "conflict":
        return "", "", True
    if not primary and allow_session:
        primary = _conversation_peer_name(store, cid)
    search = _recipient_search_term(store, peer, primary, names=names, allow_short=allow_short)
    if (search and allow_session and peer in names[1]
            and _search_needs_cursor(store, _recipient_account(store), peer, search)):
        # A shared display name may coexist with an independent, searchable name on this same peer.
        for alias in (names[0].get(peer), *names[1].get(peer, ())):
            if not alias or alias == primary or names[2].get(_recipient_key(alias)) != {peer}:
                continue
            term = _recipient_search_term(store, peer, alias, names=names, allow_short=allow_short)
            if term and not _search_needs_cursor(store, _recipient_account(store), peer, term):
                return primary, term, False
    if not search and allow_cursor_hint and allow_short and peer in names[2].get(_recipient_key(primary), ()):
        # A punctuation-only search is merely a navigation hint. Its first
        # result is never sufficient evidence, even if the name is unique.
        signature = _recipient_search_signature(primary)
        if signature and all(unicodedata.category(ch)[0] in "PS" for ch in signature):
            search = signature
        elif re.fullmatch(r"[A-Za-z0-9]{1,2}(?: +[A-Za-z0-9]{1,2})+", primary):
            search = max(primary.split(), key=len)
    if allow_session and allow_short and (not search or _misrouted_search_held(_recipient_account(store), cid, search)):
        anchor = _inbound_search_anchor(store, _recipient_account(store), cid)
        if anchor:
            return _UNNAMED_CHAT, anchor[1], False
        if not search and allow_cursor_hint and (cid in recipient_locator.unread_targets(store)
                or _opening_clock_pair(store, _recipient_account(store), cid)):
            # The sentinel only navigates a verified list row. Never paste it into search.
            return _UNNAMED_CHAT, _UNNAMED_CHAT, False
    return (primary, search, False) if search else ("", "", False)


def _recipient_term_for_send(store: Store, cid: str, names=None, *, allow_session: bool = True,
                             allow_short: bool = True) -> str:
    return _recipient_search_choice(store, cid, names, allow_session=allow_session,
                                    allow_short=allow_short)[0]


def _needs_direct_name(cid: str, name: object) -> bool:
    return cid.startswith("S:") and str(name or "").strip() in ("", cid)


def _scan_recent_inbounds(store: Store) -> list[dict]:
    inbounds = [message for message in store.recent(limit=60) if not message.get("is_self")]
    # A nonempty legacy parse can still have lost a leading date or emoji bracket.
    text_rows = [message for message in inbounds if str(message.get("conv_id") or "").startswith("S:")
                 and message.get("type") in (0, 2, 573)]
    if text_rows:
        connection = store._conn("message.db")
        if connection is not None:
            try:
                for message in text_rows:
                    message["text"] = _recover_inbound_text(connection, message["conv_id"], message)
            finally:
                connection.close()
    return inbounds


def scan(store: Store, cfg: dict) -> int:
    """把新的对方消息登记进 reply_log。返回新增条数。"""
    added = 0
    names = None
    for m in _scan_recent_inbounds(store):
        cid = m.get("conv_id") or ""
        if not cid:
            continue
        if _needs_direct_name(cid, m.get("conv_name")):
            if names is None:
                names = _direct_contact_names(store)
            name = _name_from_direct_contact(cid, names)
            if name:
                m = {**m, "conv_name": name}
        if not match_target(m, cfg["target"]):
            continue
        if rlog.record_incoming(m):
            added += 1
            log("inbound_enqueued", scope="scan", conv_id=cid, message_id=str(m.get("id") or ""),
                conv_name=str(m.get("conv_name") or "")[:20],
                msg_time=int(m.get("time") or 0),
                text=str(m.get("text") or "").replace("\n", " ")[:40])
    return added + scan_unread(store, cfg)


def scan_unread(store: Store, cfg: dict) -> int:
    """補掃企微未讀游標，避免舊會話未讀消息落在全局最近 60 條之外。"""
    session_db = store._conn("session.db")
    message_db = store._conn("message.db")
    if session_db is None or message_db is None:
        if session_db is not None:
            session_db.close()
        if message_db is not None:
            message_db.close()
        return 0

    added = 0
    cursor_message_count = 0
    cursor_fallback_count = 0
    selected_count = 0
    unmatched_count = 0
    contact_names = None
    try:
        try:
            unread_rows = session_db.execute(
                "SELECT conversation_id,begin_cursor,current_cursor,unread_count "
                "FROM unread_conversation_table WHERE unread_count>0"
            ).fetchall()
        except Exception:  # noqa: BLE001 - 企微不同版本可能没有未读游标表
            return 0

        names = {str(row.get("id") or ""): str(row.get("name") or "") for row in store.sessions()}
        self_id = str(store.self_id() or "")
        if not self_id:
            return 0  # Cannot distinguish customer messages from our own sends.
        for unread in unread_rows:
            cid = str(unread["conversation_id"] or "")
            if _conv_kind(cid) != "single":
                continue
            try:
                cursor_rows = message_db.execute(
                    "SELECT message_id FROM message_table "
                    "WHERE conversation_id=? AND server_id>=? AND server_id<=? "
                    "ORDER BY server_id",
                    (cid, int(unread["begin_cursor"]), int(unread["current_cursor"])),
                ).fetchall()
            except Exception:  # noqa: BLE001 - skip an unsupported/corrupt conversation row
                continue
            ids = {str(row["message_id"]) for row in cursor_rows}
            id_order = {str(row["message_id"]): index for index, row in enumerate(cursor_rows)}

            count = max(1, int(unread["unread_count"] or 1))
            messages = store.messages(cid, limit=min(5000, max(100, count * 8 + 20)))
            inbound = [
                message for message in messages
                if not (self_id and str(message.get("sender_id") or "") == self_id)
            ]
            if ids:
                cursor_message_count += len(ids)
                incoming = [message for message in inbound if str(message.get("id")) in ids]
            else:
                # Some client builds store unread cursors and message server_id
                # in different domains. Fall back to this conversation's newest
                # inbound rows, bounded by its unread count and reply ledger.
                cursor_fallback_count += 1
                incoming = inbound[-count:]
            if not incoming:
                unmatched_count += 1
                continue

            if cid.startswith("S:"):
                for message in incoming[-60:]:
                    message["text"] = _recover_inbound_text(message_db, cid, message)
            # Match drain(): prefer the newest readable text to system/non-text
            # records that can follow a customer's message in the unread cursor.
            readable = [message for message in incoming if str(message.get("text") or "").strip()]
            candidates = readable or incoming
            _, latest = max(
                enumerate(candidates),
                key=lambda pair: (
                    id_order.get(str(pair[1].get("id")), -1),
                    int(pair[1].get("time") or 0), pair[0],
                ),
            )
            selected_count += 1
            item = {
                "id": latest.get("id"),
                "conv_id": cid,
                "conv_name": names.get(cid, "") or cid,
                "text": latest.get("text") or "",
                "type": latest.get("type") or 0,
                "time": latest.get("time") or 0,
            }
            if _needs_direct_name(cid, item["conv_name"]):
                if contact_names is None:
                    contact_names = _direct_contact_names(store)
                item["conv_name"] = _name_from_direct_contact(cid, contact_names) or cid
            if not match_target(item, cfg["target"]):
                continue
            # An unread badge cannot revive an already consumed flow trigger.
            has_flow = _flow_state is not None and _flow_state.get(cid) is not None
            if rlog.record_unread(item, allow_requeue=not has_flow):
                added += 1
                log("inbound_enqueued_unread", scope="scan", conv_id=cid,
                    message_id=str(item.get("id") or ""), msg_time=int(item.get("time") or 0),
                    text=str(item.get("text") or "").replace("\n", " ")[:40],
                    requeue=bool(has_flow))
    finally:
        session_db.close()
        message_db.close()
    if unread_rows:
        log(
            f"[未读扫描] 会话 {len(unread_rows)}，游标消息 {cursor_message_count}，"
            f"游标回退 {cursor_fallback_count}，"
            f"可处理 {selected_count}，入队/重排 {added}，未匹配 {unmatched_count}"
        )
    return added


def bootstrap(store: Store, cfg: dict) -> None:
    """首次建表：太老的历史消息直接标 skipped，避免一次性回几百条。"""
    if rlog.stats().get("total"):
        # 旧版把群事件和私聊放在同一个待发队列。启动时移出，避免占满前 200 个名额。
        for row in rlog.pending(limit=sys.maxsize):
            if _conv_kind(row["conv_id"]) == "group":
                rlog.mark_skipped(row["message_id"], row["conv_id"], "群聊不参与自动接待")
        return
    cutoff = time.time() - cfg["backfill_hours"] * 3600
    kept = skipped = 0
    for m in store.recent(limit=60):
        if m.get("is_self"):
            continue
        cid = m.get("conv_id") or ""
        if not cid or not match_target(m, cfg["target"]):
            continue
        if not rlog.record_incoming(m):
            continue
        if int(m.get("time") or 0) < cutoff:
            rlog.mark_skipped(str(m["id"]), cid, "历史消息（初始化跳过）")
            skipped += 1
        else:
            kept += 1
    log(f"初始化：保留最近 {cfg['backfill_hours']:g} 小时 {kept} 条待补发，跳过历史 {skipped} 条")


def pick_reply(conv_id: str, cfg: dict) -> tuple[str, str]:
    """按场景选回复：该会话没回过 -> 首次，否则 -> 后续。"""
    if rlog.sent_count(conv_id) == 0:
        return cfg["reply_first"], "首次接触"
    return cfg["reply_next"], "继续对话"


_brain = None  # 由 main() 注入；None 表示用固定文本
_flow_state: flow_state_mod.FlowState | None = None
_flow_cache: dict | None = None
_last_flow_followup_at = 0.0


def _flow_store() -> flow_state_mod.FlowState:
    """Lazy-open the durable flow cursor; tests can replace the module global."""
    global _flow_state
    if _flow_state is None:
        _flow_state = flow_state_mod.FlowState(ROOT / "state" / "flow_state.db")
    return _flow_state


class FlowConfigUnavailable(RuntimeError):
    """The device must wait for its flow configuration before sending."""


def _load_flow(*, force: bool = False) -> dict | None:
    global _flow_cache
    if _brain is None or not hasattr(_brain, "flow"):
        return None
    data = _brain.flow(force=force)
    if isinstance(data, dict) and data.get("blocked"):
        raise FlowConfigUnavailable(str(data.get("detail") or "流程配置不可执行，暂停自动发送"))
    if isinstance(data, dict) and data.get("pending"):
        raise FlowConfigUnavailable("流程配置尚未同步成功，保留本轮待发")
    generation = getattr(_brain, "reply_mode_generation", None)
    if isinstance(generation, str) and (
        data.get("reply_mode_id", "") != generation
        or data.get("provider", "agent") != _brain.reply_provider
    ):
        raise FlowConfigUnavailable("本机流程版本与已确认的回复来源不一致")
    _flow_cache = data if isinstance(data, dict) and data.get("ok", True) and data.get("nodes") else None
    return _flow_cache


def _flow_node(flow: dict, key: str) -> dict | None:
    return next((node for node in flow.get("nodes", []) if node.get("node_key") == key), None)


def _is_prior_flow(snapshot: dict) -> bool:
    generation = getattr(_brain, "reply_mode_generation", None)
    return isinstance(generation, str) and (
        _brain.reply_provider == "dify" or snapshot.get("reply_mode_id", "") != generation
    )


def _flow_for_row(row: dict | None, fallback: dict | None) -> dict | None:
    """Use the per-conversation snapshot so publishing a new flow cannot rewrite an in-flight chat."""
    if row:
        raw = row.get("snapshot_json")
        if raw:
            try:
                snapshot = json.loads(raw) if isinstance(raw, str) else raw
                if isinstance(snapshot, dict) and snapshot.get("nodes"):
                    if _is_prior_flow(snapshot):
                        return None
                    return snapshot
            except (TypeError, ValueError):
                pass
    return fallback


def _flow_next(flow: dict, from_key: str, trigger: str, hint: str = "") -> dict | None:
    edges = sorted([edge for edge in flow.get("edges", []) if edge.get("from_key") == from_key],
                   key=lambda edge: int(edge.get("priority") or 0), reverse=True)
    if trigger == "reply":
        lowered = hint.casefold()
        keyword = [edge for edge in edges if edge.get("trigger") == "keyword" and str(edge.get("condition_value") or "").casefold() in lowered]
        if keyword:
            return _flow_node(flow, keyword[0].get("to_key", ""))
        edges = [edge for edge in edges if edge.get("trigger") == "any_reply"]
    elif trigger == "timeout":
        edges = [edge for edge in edges if edge.get("trigger") == "timeout"]
    else:
        edges = [edge for edge in edges if edge.get("trigger") == "default"]
    return _flow_node(flow, edges[0].get("to_key", "")) if edges and edges[0].get("to_key") else None


def _foreground_sample() -> dict:
    try:
        hwnd = _user32.GetForegroundWindow()
        if hwnd:
            pid = wt.DWORD()
            window_class = ctypes.create_unicode_buffer(128)
            _user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
            _user32.GetClassNameW(hwnd, window_class, len(window_class))
            return {"foreground_pid": pid.value, "window_class": re.sub(r"[^\w.-]", "_", window_class.value)}
    except Exception:  # A diagnostic must never interrupt a send.
        pass
    return {}


def _is_recipient_picker(foreground: dict) -> bool:
    return foreground.get("window_class", "").casefold() == "weworkselectuser"


def _has_background_recipient_picker(pid: int) -> bool:
    gui = win.win32gui
    found = False

    def inspect(hwnd, _):
        nonlocal found
        try:
            if (gui.GetClassName(hwnd).casefold() == "weworkselectuser" and gui.IsWindowVisible(hwnd)
                    and win.win32process.GetWindowThreadProcessId(hwnd)[1] == pid):
                found = True
        except Exception:  # The window may have closed during enumeration.
            pass
        return True

    gui.EnumWindows(inspect, None)
    return found


def _is_wecom_window_owner(pid: int) -> bool:
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.OpenProcess.argtypes = (wt.DWORD, wt.BOOL, wt.DWORD)
    kernel.OpenProcess.restype = wt.HANDLE
    kernel.QueryFullProcessImageNameW.argtypes = (wt.HANDLE, wt.DWORD, wt.LPWSTR, ctypes.POINTER(wt.DWORD))
    kernel.CloseHandle.argtypes = (wt.HANDLE,)
    process = kernel.OpenProcess(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
    if not process:
        return False
    try:
        path = ctypes.create_unicode_buffer(32768)
        size = wt.DWORD(len(path))
        return bool(kernel.QueryFullProcessImageNameW(process, 0, path, ctypes.byref(size))) and (
            PureWindowsPath(path.value).name.casefold() == "wxwork.exe"
        )
    finally:
        kernel.CloseHandle(process)


def desktop_send_ready(route: str) -> tuple[bool, str]:
    """Check the sender's target before and after any send-time restoration."""
    hwnd = pid = 0
    visible = False
    reason = "desktop_unavailable"
    foreground = {}
    try:
        restored = None
        for _ in range(2):
            if not _reply_desktop_active():
                reason = "desktop_unavailable"
                break
            foreground = _foreground_sample()
            if _is_recipient_picker(foreground):
                reason = "recipient_picker_open"
                break
            target = win.find_window()
            if not target:
                reason = "window_missing"
                break
            hwnd = target["hwnd"]
            gui = win.win32gui
            if not gui.IsWindow(hwnd):
                reason = "window_missing"
                break
            _, pid = win.win32process.GetWindowThreadProcessId(hwnd)
            if restored and (hwnd, pid) != restored:
                reason = "window_changed"
                break
            visible = bool(gui.IsWindowVisible(hwnd))
            if not target["visible"] or not visible:
                reason = "window_hidden"
                break
            if _has_background_recipient_picker(pid):
                reason = "recipient_picker_open"
                break
            cloaked = wt.DWORD()
            dwm = ctypes.WinDLL("dwmapi")
            dwm.DwmGetWindowAttribute.argtypes = (wt.HWND, wt.DWORD, ctypes.c_void_p, wt.DWORD)
            if dwm.DwmGetWindowAttribute(hwnd, 14, ctypes.byref(cloaked), ctypes.sizeof(cloaked)) != 0:
                reason = "window_probe_failed"
                break
            if cloaked.value or not gui.IsWindowEnabled(hwnd):
                reason = "window_unavailable"
                break
            if gui.GetClassName(hwnd) != "WeWorkWindow" or not _is_wecom_window_owner(pid):
                reason = "window_owner_unverified"
                break
            minimized = route != "health" and win.user32.IsIconic(hwnd)
            foreground = _foreground_sample()
            if _is_recipient_picker(foreground):
                reason = "recipient_picker_open"
                break
            if not minimized:
                return True, ""
            reason = "window_minimized"
            if restored:
                break
            restored = (hwnd, pid)
            win.user32.ShowWindow(hwnd, 9)  # SW_RESTORE
            time.sleep(0.4)
    except Exception:  # A failed probe cannot authorize sending.
        reason = "window_probe_failed"
    if route != "health":
        if reason != "recipient_picker_open":
            foreground = _foreground_sample()
        log("wecom_send_window_blocked", level="warning", scope="send", route=route,
            reason_code=reason, hwnd=hwnd, window_pid=pid, visible=visible, **foreground)
    if reason == "recipient_picker_open":
        return False, _RECIPIENT_PICKER_BLOCKED
    return False, "企微发送窗口不可用，本次未执行发送"


def _reply_send_window_reason() -> str:
    ready, detail = desktop_send_ready("health")
    if ready:
        return "ready"
    return "recipient_picker_open" if detail == _RECIPIENT_PICKER_BLOCKED else "desktop_unavailable"


_recipient_reports: dict[tuple[str, str], tuple[str, str]] = {}
_recipient_report_lock = threading.Lock()


def _recipient_account(store: Store) -> str:
    account = store.self_id()
    return account if isinstance(account, str) and account not in ("", "unknown") else ""


def _recipient_other(account: str, cid: str) -> str:
    if not account or not cid.startswith("S:"):
        return ""
    members = cid[2:]
    prefix, suffix = account + "_", "_" + account
    other = (members[len(prefix):] if members.startswith(prefix) else
             members[:-len(suffix)] if members.endswith(suffix) else "")
    return other if other != account else ""


def _recipient_names(store: Store, *, allow_missing_remarks: bool = False) -> tuple[dict, dict, dict[str, set[str]]] | None:
    """Read nickname and both searchable remark fields from the current Store."""
    try:
        contacts = store.contacts()
        con = store._conn("user.db")
        if con is None:
            return None
        remarks = {}
        with closing(con):
            columns = ({row[1] for row in con.execute("PRAGMA table_info(external_user_relation_v3)")}
                       if allow_missing_remarks else {"user_id", "real_remarks", "remarks"})
            if "user_id" in columns:
                real_column = "real_remarks" if "real_remarks" in columns else "''"
                fallback_column = "remarks" if "remarks" in columns else "''"
                for contact_id, real, fallback in con.execute(
                    f"SELECT user_id,{real_column},{fallback_column} FROM external_user_relation_v3 "
                    f"WHERE TRIM(COALESCE({real_column},''))<>'' OR TRIM(COALESCE({fallback_column},''))<>''"
                ):
                    remarks[str(contact_id)] = (str(real or "").strip(), str(fallback or "").strip())
        owners: dict[str, set[str]] = {}
        for contact_id in set(contacts) | set(remarks):
            values = (str(contacts.get(contact_id) or ""), *remarks.get(contact_id, ()))
            for value in values:
                key = _recipient_key(value)
                if key:
                    owners.setdefault(key, set()).add(str(contact_id))
        return contacts, remarks, owners
    except (OSError, sqlite3.Error, AttributeError, TypeError):
        return None


def _resolve_recipient(store: Store, cid: str, binding: dict | None,
                       names: tuple[dict, dict, dict[str, set[str]]] | None = None) -> tuple[str, str]:
    """Return a safe search term and any binding status to publish."""
    other = _recipient_other(_recipient_account(store), cid)
    if not other or (binding and binding["status"] in {"conflict", "needs_confirmation"}):
        return "", ""
    names = names if names is not None else _recipient_names(store)
    if names is None:
        return "", ""
    contacts, remarks, search_owners = names
    nickname = str(contacts.get(other) or "").strip()
    real_remark, fallback = remarks.get(other, ("", ""))
    term = binding["remark"] if binding else (real_remark or fallback or nickname)
    key = _recipient_key(term)
    if not key:
        return "", ""
    owners = search_owners.get(key, set())
    if binding:
        if (real_remark or fallback) != term or owners != {other}:
            return "", "needs_confirmation" if binding["status"] == "verified" else ""
        return term, "verified"
    # 2026-12-15 用户确认：同名、备注被多人共用不再判冲突，原样返回搜索词。
    # 只确认这个名称确实属于当前联系人，避免拿别人的备注去搜。
    return (term, "") if other in owners else ("", "")


def _local_recipient_term(store: Store, cid: str, names=None) -> str:
    if names is None:
        names = _recipient_names(store, allow_missing_remarks=True)
    return _resolve_recipient(store, cid, None, names)[0] if names is not None else ""


def _recipient_search_signature(name: str) -> str:
    """搜索用的身份签名：保留表情、标点、数字，只去掉空白与不可见字符。

    2026-12-14：`_recipient_search_key()` 只留 `isalnum()`，`🐴`、`？`、空格
    昵称会被归一化成空串，于是「这个会话没有可唯一搜索的名称」永久 held。
    但判断「是否同名」比的是客户看得见的那串字，表情和标点必须参与比较。
    """
    normalized = unicodedata.normalize("NFC", name or "").casefold()
    return "".join(
        char for char in normalized
        if not char.isspace()
        and char not in "\u115f\u1160\u3164\uffa0"
        and unicodedata.category(char) != "Cf"
        and not ("\ufe00" <= char <= "\ufe0f"
                 or "\U000e0100" <= char <= "\U000e01ef")
    )


def _recipient_search_key(name: str) -> str:
    return "".join(char for char in _recipient_key(name)
                   if char.isalnum() and char not in "\u115f\u1160\u3164\uffa0")


def _picker_search_digest(term: str) -> str:
    return sha256(" ".join(unicodedata.normalize("NFC", term).casefold().split()).encode()).hexdigest()


def _picker_search_held(account: str, cid: str, term: str) -> bool:
    return bool(account and term and rlog.picker_search_held(account, cid, _picker_search_digest(term)) is True)


_pending_misroute_holds: set[tuple[str, str, str]] = set()


def _misrouted_search_held(account: str, cid: str, term: str) -> bool:
    peer = _recipient_other(account, cid)
    if not peer or not term:
        return False
    key = (account, peer, _picker_search_digest(term))
    if key in _pending_misroute_holds:
        try:
            rlog.hold_misrouted_search(*key)
        except (OSError, sqlite3.Error):
            pass  # Do not reuse a proven unsafe search while persistence is unavailable.
        else:
            _pending_misroute_holds.discard(key)
        return True
    return rlog.misrouted_search_held(*key) is True


def _flow_search_held(store: Store, cid: str) -> bool:
    account = _recipient_account(store)
    peer = _recipient_other(account, cid)
    if not peer:
        return False
    binding = remote_cfg.recipient_bindings(account).get(cid) if _recipient_binding_enabled else None
    if binding:
        name, _ = _resolve_recipient(store, cid, binding)
        search = _recipient_search_term(store, peer, name, preserve=True)
    else:
        _, search, _ = _recipient_search_choice(store, cid, allow_session=not _recipient_binding_enabled)
    return _misrouted_search_held(account, cid, search)


def _session_aliases(account, sessions):
    return [(str(session.get("name") or ""), _recipient_other(account, cid) or cid)
                       for session in sessions if (cid := str(session.get("id") or ""))
                       and session.get("name") != cid]


def _recipient_search_term(store: Store, peer: str, name: str, *, preserve: bool = False,
                           names=None, allow_short: bool = True) -> str:
    """Choose a native search term. Ambiguous matches need evidence after navigation."""
    if not peer or not name:
        return ""
    if names is None:
        names = _recipient_names(store, allow_missing_remarks=True)
    if not names:
        return ""
    _, remarks, owners = names
    account = _recipient_account(store)
    try:
        sessions = store.sessions(limit=-1, with_names=False)
    except (OSError, sqlite3.Error, AttributeError, TypeError):
        return ""
    session_aliases = _session_aliases(account, sessions)
    key = _recipient_key(name)
    if peer not in owners.get(key, ()) and not any(
        owner == peer and _recipient_key(alias) == key for alias, owner in session_aliases
    ):
        return ""
    words = re.findall(r"[^\W_\u115f\u1160\u3164\uffa0]+", name)
    pieces = [word for word in sorted(words, key=len, reverse=True)
              if _recipient_key(word) != key and _opening_recovery_term_safe(_recipient_search_key(word))]
    # WeCom treats space-separated names such as "Mira Orion" as separate
    # queries, even when both rows belong to the same contact. Never fall back
    # to the full nickname when none of its individual terms is safe.
    separated = (len(words) > 1 and any(char.isspace() for char in name)
                 and (bool(pieces) or bool(re.search(r"[A-Za-z]", name))))
    has_remark = any(remarks.get(peer, ()))
    split_search = not preserve and not has_remark and separated
    terms = [] if split_search else [name]
    punctuation = any(not (char.isalnum() or char == " ") or char in "\u115f\u1160\u3164\uffa0"
                      for char in name)
    if split_search or (not preserve and punctuation and not has_remark):
        terms[:0] = pieces
    candidates = [term for term in terms if _opening_recovery_term_safe(_recipient_search_key(term))
                  and any(char.isalpha() for char in term)]
    if len(candidates) > 1:
        # Prefer a distinguishing word over a shared suffix such as “applicant”.
        for term in candidates:
            if not _search_has_competitor(peer, term, owners, session_aliases):
                return term
    if candidates:
        return candidates[0]
    # 旧路径挑不出词（单字「想」、单字英文「D」、纯表情「🐴」、两位「GG」等）：
    # 只要昵称里至少有一个字母/数字或表情（Unicode So），且不含空格，就原样搜。
    # 纯标点及拆不出长词的短名只能交给带原会话未读核验的搜索路径。
    signature = _recipient_search_signature(name)
    visible = name.strip()
    searchable = any(char.isalnum() or unicodedata.category(char) == 'So'
                     for char in signature)
    if signature and searchable and not any(char.isspace() for char in visible):
        return visible
    return ""


def _queue_recipient_report(account: str, cid: str, status: str, remark: str = "") -> None:
    if not account or not status:
        return
    with _recipient_report_lock:
        _recipient_reports[(account, cid)] = (status, remark)


def _publish_recipient_reports(bridge) -> None:
    if not bridge or not getattr(bridge, "enabled", False):
        return
    with _recipient_report_lock:
        work = list(_recipient_reports.items())[:10]
    for (account, cid), (status, remark) in work:
        try:
            bridge.report_recipient_binding(account, cid, status, remark)
        except HTTPError as exc:
            if exc.code not in (404, 409, 422):
                return
        except (OSError, ValueError):
            return
        with _recipient_report_lock:
            if _recipient_reports.get((account, cid)) == (status, remark):
                _recipient_reports.pop((account, cid))


def _missing_name_recovery_history(store: Store, account: str, cid: str, row: dict) -> float | None:
    """Prove the stored inbound still identifies the live turn and has no later outbound."""
    peer = _recipient_other(account, cid)
    if not peer:
        return None
    try:
        variants = (f"S:{account}_{peer}", f"S:{peer}_{account}")
        alternate = variants[1] if cid == variants[0] else variants[0]
        if alternate != cid and rlog.recipient_recovery_other_order_uncertain(alternate, float(row["msg_time"] or 0)):
            return None
        if _is_contact_welcome(cid, row):
            return 0 if _contact_welcome_unsent(store, account, cid) else None
        reviewed = row.get("last_step") == "reviewed-title-recovery-queued"
        database = store._conn("message.db")
        if database is None:
            return None
        with closing(database):
            latest = database.execute(
                """SELECT message_id,send_time,content_type,content,conversation_id FROM message_table
                   WHERE conversation_id IN (?,?) AND CAST(sender_id AS TEXT)=? AND (content_type<>1011 OR content_type IS NULL)
                   ORDER BY send_time DESC,message_id DESC LIMIT 1""", (*variants, peer),
            ).fetchone()
            outbound = database.execute(
                "SELECT max(send_time) FROM message_table WHERE conversation_id IN (?,?) AND CAST(sender_id AS TEXT)=?",
                (*variants, account),
            ).fetchone()
        if (latest and latest[4] == cid and str(latest[0]) == str(row["message_id"])
                and float(latest[1]) == float(row["msg_time"])):
            if latest[2] not in (0, 2, 573) or not latest[3]:
                return None
            if reviewed:
                text = _read_message_text(latest[3], latest[2])
                if not text or text.strip() != (row["in_text"] or "").strip():
                    return None
            return float(outbound[0] or 0) if outbound else None
    except (OSError, ValueError, TypeError, sqlite3.Error):
        pass
    return None


def _is_contact_welcome(cid: str, row: dict) -> bool:
    return rlog.is_contact_welcome({**row, "conv_id": cid})


def _contact_welcome_unsent(store: Store, account: str, cid: str) -> bool:
    """An added contact with any subsequent chat history uses the normal inbound path."""
    peer = _recipient_other(account, cid)
    if not peer or not _opening_account_matches(store, account):
        return False
    variants = (f"S:{account}_{peer}", f"S:{peer}_{account}")
    greeted = _load_greeted()
    if any(not _is_first_contact(value, greeted) or (value != cid and rlog.has_unconfirmed_opening(value))
           for value in variants):
        return False
    try:
        db = store._conn("message.db")
        if db is not None:
            with closing(db):
                found = db.execute("""SELECT 1 FROM message_table
                    WHERE conversation_id IN (?,?) AND (content_type<>1011 OR content_type IS NULL) LIMIT 1""",
                    variants).fetchone()
                return not found
    except (OSError, sqlite3.Error):
        pass
    return False


def _same_ambiguous_search(store: Store, account: str, peer: str, row: dict,
                           name: str, search: str) -> bool:
    """A failed search is evidence about one inbound and alias, never the whole contact."""
    previous = _recipient_search_signature(row.get("conv_name") or "")
    if name != _UNNAMED_CHAT and previous != _recipient_search_signature(name):
        return False
    if row.get("error") == _STUCK_SEARCH:
        return True
    return (row.get("error") in (_AMBIGUOUS_RECIPIENT, _LEGACY_AMBIGUOUS_RECIPIENT)
            and (_search_needs_cursor(store, account, peer, search) or name == _UNNAMED_CHAT))


def _recipient_hold_reason(evidence: dict, detail: str) -> str:
    if evidence.get("unsent"):
        if evidence.get("search_stuck"):
            return _STUCK_SEARCH
        if evidence.get("ambiguous_search"):
            return _AMBIGUOUS_RECIPIENT
    return detail


def _intake_exchange(store, account, cid, mid, *, confirmed_reply=None):
    """An already-read first answer to our age/location question, bound to one private chat."""
    peer = _recipient_other(account, cid)
    if not peer or not _opening_account_matches(store, account):
        return None
    reverse = f"S:{peer}_{account}" if cid == f"S:{account}_{peer}" else f"S:{account}_{peer}"
    try:
        with closing(store._conn("message.db")) as db:
            rows = db.execute("""SELECT message_id,send_time,CAST(sender_id AS TEXT),content_type,content
                FROM message_table WHERE conversation_id IN (?,?) AND content_type IS NOT 1011
                ORDER BY send_time DESC,message_id DESC LIMIT 5""", (cid, reverse)).fetchall()
            if confirmed_reply:
                if len(rows) != 4 or rows[0][2] != account or rows[0][3] not in (0, 2, 573):
                    return None
                sent = rows.pop(0)
                if (str(sent[0]), _to_ts(sent[1]), _opening_outbound_text(sent[4])) != confirmed_reply:
                    return None
            if (len(rows) != 3 or str(rows[0][0]) != str(mid)
                    or [row[2] for row in rows] != [peer, account, peer]
                    or any(row[3] not in (0, 2, 573) for row in rows)):
                return None
            end, asked, start = (_to_ts(row[1]) for row in rows)
            latest = confirmed_reply[1] if confirmed_reply else end
            if (not start or not start <= asked < end <= start + 300 or not end <= latest <= end + RECOVERY_REPLY_MAX_AGE
                    or _history_day(start) != 0 or not 0 <= time.time() - latest < RECOVERY_REPLY_MAX_AGE):
                return None
            answer, prompt, greeting = ("".join(_read_message_text(row[4], row[3]).split()) for row in rows)
            if (not _CONTACT_GREETING.fullmatch(greeting) or len(greeting) < 12
                    or not re.fullmatch(r"[0-9]{2}岁?[\u4e00-\u9fff]{2,8}", answer)
                    or not re.search(r"年龄|多大|几岁", prompt) or not re.search(r"哪|位置|地区", prompt)
                    or not 12 <= len(prompt) <= 60):
                return None
            # The UI may show only the first clock. Both minutes must identify this conversation.
            lower, upper = start - start % 60, end - end % 60 + 60
            if db.execute("""SELECT 1 FROM message_table WHERE conversation_id<>?
                    AND ((send_time>=? AND send_time<?) OR (send_time>=? AND send_time<?)) LIMIT 1""",
                    (cid, lower, upper, lower * 1000, upper * 1000)).fetchone():
                return None
            others = db.execute("""SELECT content_type,content FROM message_table WHERE conversation_id<>?
                AND content_type IN (0,2,573) AND instr(CAST(content AS BLOB),?)>0 LIMIT 101""",
                (cid, answer[-2:].encode())).fetchall()
            if len(others) > 100 or any("".join(_read_message_text(raw, kind).split()) == answer
                                        for kind, raw in others):
                return None
        return str(mid), start, asked, end, greeting, prompt, answer, confirmed_reply
    except (AttributeError, OSError, TypeError, ValueError, sqlite3.Error):
        return None


def _visible_intake(exchange, visible, frame):
    _, start, _, _, greeting, prompt, answer, confirmed_reply = exchange
    if not visible:
        visible = _read_recipient_ocr((frame,), "zh-Hans-CN")
    lines = ["".join(line.split()) for line in visible.splitlines() if line.strip()]
    if confirmed_reply:
        # The original turn is now followed by the exact confirmed Agent answer.
        # Do not authorize a different chat just because the alias is unique.
        _, stamp, body = confirmed_reply
        clock = time.strftime("%H:%M", time.localtime(stamp))
        suffix = _recipient_key(body)
        return (len(suffix) >= 20 and any(
            _recipient_key("".join(lines[i+1:])) in (suffix, _recipient_key(clock) + suffix)
            for i, line in enumerate(lines) if line == answer))
    if not lines or lines[-1] != answer:
        return False
    # In a narrow pane the final particle can wrap to a single glyph that the
    # reader omits. Keep the complete question up to the end of that line.
    # Windows OCR also renders the printed 龄 as its variant 齡.
    prompt_lines = [line.replace("年齡", "年龄") for line in lines[:-1]]
    preceding = "".join(prompt_lines)
    if greeting + prompt not in preceding and not (
            prompt.endswith("呢") and any(line.endswith(prompt[:-1]) for line in prompt_lines)
            and greeting + prompt[:-1] in preceding):
        return False
    clocks = _read_recipient_ocr((frame,), "en-US")
    minutes = ["".join(line.split()) for line in clocks.splitlines()]
    return [s.lstrip("0") for s in minutes if re.fullmatch(r"\d{1,2}:\d{2}", s)] == [
        time.strftime("%H:%M", time.localtime(start)).lstrip("0")]


def _recover_intake_opening(store, account, row, name, cutoff):
    """Allow one audited retry on new transcript evidence, including after an older catch-up."""
    cid, mid = row["conv_id"], row["message_id"]
    if account != rlog._queue_account or not _catchup_still_unanswered(store, account, row):
        return
    exchange = _intake_exchange(store, account, cid, mid)
    if not exchange or _search_needs_cursor(store, account, _recipient_other(account, cid), name):
        return
    initial = "按首次年龄地区问答和原私聊时间核对未发开场"
    retry_search = row["error"] == _STUCK_SEARCH
    search_retry = "复核搜索框焦点变化后的原私聊问答和时间"
    reason = search_retry if retry_search else initial
    previous = [rlog._CATCHUP_AUDIT_REASON]
    if retry_search:
        previous.append(initial)
        with rlog._welcome_conn() as db:
            prior = {r[0] for r in db.execute("SELECT reason FROM reply_recoveries WHERE conv_id=? AND message_id=?",
                                              (cid, mid))}
        if search_retry in prior:
            # An exhausted search must acquire new evidence before requeueing.
            # Recheck the exchange independently after normal navigation too.
            reason = "已在当前窗口核实原会话的加好友时间、问候及年龄地区答复"
            if reason in prior or rlog.pending(limit=1):
                return
            header = _chat_header_frame()
            if not header or monotonic() < getattr(store, "_next_intake_read", 0):
                return
            # Inspect at most one exhausted lookup on an idle audit, not once per poll.
            store._next_intake_read = monotonic() + 60
            snapshot = _chat_transcript(header[0])
            if (not snapshot or not _visible_intake(exchange, "", snapshot[1])
                    or _chat_header_frame() != header or _chat_transcript(header[0]) != snapshot):
                return
            previous.append(search_retry)
    placeholders = ",".join("?" for _ in previous)
    with rlog._welcome_conn() as db:
        db.execute("BEGIN IMMEDIATE")
        changed = db.execute(f"""UPDATE reply_log AS selected SET status='pending',
            last_step='catchup-queued',error=NULL WHERE id=? AND conv_id=? AND message_id=?
            AND status='held' AND last_step='recipient-blocked' AND error=? AND msg_time>=?
            AND {rlog._RECIPIENT_UNSENT} AND NOT {rlog._RECOVERY_HAS_NEWER_MESSAGE}
            AND NOT {rlog._UNCERTAIN_CONVERSATION_SEND}
            AND NOT EXISTS (SELECT 1 FROM reply_log WHERE conv_id=selected.conv_id AND status IN ('sent','unknown'))
            AND NOT EXISTS (SELECT 1 FROM opening_cards WHERE conv_id=selected.conv_id)
            AND NOT EXISTS (SELECT 1 FROM welcome_deliveries WHERE conv_id=selected.conv_id AND state<>'cancelled')
            AND NOT EXISTS (SELECT 1 FROM reply_plans WHERE conv_id=selected.conv_id AND attempted<>0)
            AND NOT EXISTS (SELECT 1 FROM reply_queue_overrides WHERE account_id=? AND conv_id=selected.conv_id AND paused=1)
            AND NOT EXISTS (SELECT 1 FROM reply_recoveries WHERE conv_id=selected.conv_id
                AND message_id=selected.message_id AND (finished_at IS NULL OR operator<>? OR outcome IS NOT 'held'
                    OR reason NOT IN ({placeholders})))""",
            (row["id"], cid, mid, row["error"], cutoff, account, rlog._CATCHUP_OPERATOR, *previous)).rowcount
        if changed:
            db.execute("""INSERT INTO reply_recoveries
                (conv_id,message_id,operator,reason,previous_status,previous_error,requested_at)
                VALUES (?,?,?,?,'held',?,?)""", (cid, mid, rlog._CATCHUP_OPERATOR, reason, row["error"], time.time()))
            log("intake_opening_queued", scope="queue", message_id=mid)


def _recover_missing_direct_names(store: Store, cfg: dict, account: str, *, bound=()) -> None:
    cutoff = time.time() - RECOVERY_REPLY_MAX_AGE
    title_retry = _guard_recipient and not _recipient_binding_enabled
    candidates = rlog.recipient_blocked_conversations(cutoff, title_retry=title_retry)
    if not candidates or not account:
        return
    names = _recipient_names(store, allow_missing_remarks=True)
    if names is None or _recipient_account(store) != account:
        return
    unavailable = remote_cfg.takeover_sessions() | remote_cfg.abandoned_sessions()
    for cid in candidates:
        peer = _recipient_other(account, cid)
        if cid in unavailable or cid in bound or not peer:
            continue
        name, search, _ = _recipient_search_choice(store, cid, names, allow_session=not _recipient_binding_enabled)
        if not name or _picker_search_held(account, cid, search) or _misrouted_search_held(account, cid, search):
            continue
        row = rlog.recipient_blocked(cid, title_retry=title_retry)
        if not row or rlog.delivery_paused(account, cid, row["message_id"]):
            continue
        nickname = str(names[0].get(peer) or name)
        if not match_target({"conv_id": cid, "conv_name": nickname}, cfg["target"]):
            continue
        if (row["scene"] == "开场" and row["last_step"] == "recipient-blocked"
                and row["error"] in (_AMBIGUOUS_RECIPIENT, _STUCK_SEARCH, _RECIPIENT_BLOCKED)
                and re.fullmatch(r"[0-9]{2}岁?[\u4e00-\u9fff]{2,8}", "".join((row["in_text"] or "").split()))):
            # The preceding age/location prompt is not a completed opening. A
            # first title veto should retry the opening before answer-only recovery.
            if row["error"] != _RECIPIENT_BLOCKED:
                _recover_intake_opening(store, account, row, name, cutoff)
                continue
            if _search_needs_cursor(store, account, peer, search) or not _catchup_still_unanswered(store, account, row):
                continue
            with rlog._welcome_conn() as db:
                prior = db.execute("SELECT 1 FROM reply_recoveries WHERE conv_id=? AND message_id=?",
                                   (cid, row["message_id"])).fetchone()
            if not prior and _intake_exchange(store, account, cid, row["message_id"]):
                _recover_intake_opening(store, account, row, name, cutoff)
                continue
        if _same_ambiguous_search(store, account, peer, row, name, search):
            continue
        local_remark = name in names[1].get(peer, ())
        legacy_hold = row["last_step"] == "held" and row["error"] == _RECIPIENT_BLOCKED
        outbound = _missing_name_recovery_history(store, account, cid, row)
        reply_only = bool(outbound) and (local_remark or legacy_hold)
        if rlog.restore_recipient_blocked(
            cid, row["message_id"], conv_name=name, cutoff=cutoff, outbound_at=outbound,
            missing_name=row["error"] == "会话没有可搜索的名字" and row["status"] == "skipped",
            title_retry=legacy_hold, reply_only=reply_only,
            first_contact=(_is_contact_welcome(cid, row) or row["last_step"] == "recipient-blocked") and outbound == 0,
        ):
            log("recipient_recovery_queued", scope="send", conv_id=cid, message_id=row["message_id"],
                source="local_remark" if local_remark else "native_title" if legacy_hold else "contact_name")


def _recovered_name_still_safe(store: Store, account: str, cid: str, row: dict, name: str) -> bool:
    reviewed = row["last_step"] == "reviewed-title-recovery-queued"
    if reviewed:
        data_dir = getattr(store, "data_dir", None)
        try:
            current = find_data_dir()
            if (not isinstance(data_dir, Path) or not current or data_dir.resolve() != current.resolve()
                    or not (data_dir / "message.db").is_file()):
                return False
            source_stamp = wal_signature(data_dir)
        except (OSError, RuntimeError, KeyError):
            return False
    try:
        refresh_store(store)
    except (OSError, RuntimeError, sqlite3.Error):
        return False
    if _recipient_account(store) != account or (
        _recipient_binding_enabled and not remote_cfg.recipient_binding_account_active(account)
    ):
        return False
    binding = remote_cfg.recipient_bindings(account).get(cid) if _recipient_binding_enabled else None
    if binding:
        peer = _recipient_other(account, cid)
        term = _resolve_recipient(store, cid, binding)[0]
        if (binding["status"] != "verified" or term != name
                or not _recipient_search_term(store, peer, term, preserve=True)):
            return False
    elif _recipient_term_for_send(store, cid, allow_session=not _recipient_binding_enabled) != name:
        return False
    if reviewed:
        requested_at = float(row.get("reviewed_title_requested_at") or 0)
        if not 0 <= time.time() - requested_at < REVIEWED_TITLE_RETRY_WINDOW:
            return False
        if cid in remote_cfg.takeover_sessions() or cid in remote_cfg.abandoned_sessions():
            return False
    elif float(row["msg_time"] or 0) < time.time() - RECOVERY_REPLY_MAX_AGE:
        return False
    outbound = _missing_name_recovery_history(store, account, cid, row)
    if reviewed and (store.data_dir != data_dir or wal_signature(data_dir) != source_stamp):
        return False
    if row["last_step"] == "title-recovery-queued" and row["scene"] == "开场":
        return outbound == 0
    return outbound is not None and outbound < float(row["msg_time"] or 0)


def _refresh_recipient_recoveries(store: Store) -> None:
    account = _recipient_account(store)
    if not account or not remote_cfg.recipient_binding_account_active(account):
        return
    now = time.time()
    bindings = remote_cfg.recipient_bindings(account)
    unavailable = remote_cfg.takeover_sessions() | remote_cfg.abandoned_sessions()
    blocked_conversations = set(rlog.recipient_blocked_conversations(now - REPORT_FIRST_WINDOW))
    if not bindings and not blocked_conversations:
        return
    names = _recipient_names(store)
    if names is None:
        return
    for cid in set(bindings) | blocked_conversations:
        if cid in unavailable or not _recipient_other(account, cid):
            continue
        binding = bindings.get(cid)
        if not binding:
            continue
        name, report = _resolve_recipient(store, cid, binding, names)
        if report and report != binding["status"]:
            _queue_recipient_report(account, cid, report, binding["remark"])
        if not name or binding["status"] != "verified":
            continue
        blocked = rlog.recipient_blocked(cid)
        search = (_recipient_search_term(store, _recipient_other(account, cid), name, preserve=True, names=names)
                  if blocked else "")
        if (blocked and blocked["msg_time"] >= now - RECOVERY_REPLY_MAX_AGE
                and not rlog.delivery_paused(account, cid, blocked["message_id"])
                and search and not _picker_search_held(account, cid, search)
                and not _same_ambiguous_search(store, account, _recipient_other(account, cid), blocked, name, search)
                and not _misrouted_search_held(account, cid, search)):
            outbound = _missing_name_recovery_history(store, account, cid, blocked)
            rlog.restore_recipient_blocked(
                cid, blocked["message_id"], conv_name=name,
                cutoff=now - RECOVERY_REPLY_MAX_AGE, outbound_at=outbound,
                first_contact=_is_contact_welcome(cid, blocked),
            )



_guard_recipient = False
_recipient_binding_enabled = False
# 标题 OCR 路线已整体废弃，恒为 False，config.json 的 verify_recipient_ocr 不再生效。
#
# 为什么不用：会话标题是 CEF 画在画布上的，Win32 读不到文本、UI Automation
# 也只拿到窗口壳（实测 TOTAL_VISITED=6），OCR 是唯一手段，但它对真实客户名
# 天然不可靠——2026-11-28 现场 15 个最近会话里 7 个的核验目标是 `，`、`1`、
# `🐒`、`ㅤ`（U+3164 渲染为空白）这类，OCR 在原理上就读不出来，结果 46 条客户
# 消息被 held 永久挂起。2026-12-08 又复现一次：8 个会话、开场被拦、
# 客户 15:48 说的话 15:49 被整轮跳过，一条没回。
#
# 现在落点由三处库内事实承担：
#   1. _resolve_recipient 只在名字全库唯一时才给出搜索词（进错会话的前提被消除）
#   2. 发送后 _find_new_sent 从 message.db 读新消息的 conversation_id 与
#      expect_id 比对，不一致标 unknown（见 send._find_new_sent）
#   3. 标题帧像素比对（_recipient_heading 的返回值相等性），只挡「会话被切走」，
#      不认字；截不到标题时静默放行
# 详见 docs/收件人核验-OCR路线废弃-20261208.md。
_recipient_ocr_enabled = False
_TitleRaster = tuple[int, int, bytes]
_RecipientHeading = tuple[int, bytes, bytes, _TitleRaster, bool]
_recipient_proof: tuple[str, _RecipientHeading] | None = None
_recipient_cursor_frame: tuple[int, str] | None = None
_RECIPIENT_BLOCKED = "发送前无法核对企微当前会话，已保留待回复记录"
_LEGACY_AMBIGUOUS_RECIPIENT = "搜索后无法确认原私聊，已暂停本条重试，设置唯一备注后可恢复"
_AMBIGUOUS_RECIPIENT = "尚未核实原私聊，等待新的来信或会话信息"
_STUCK_SEARCH = "企微搜索未进入原私聊，等待新的来信或会话信息"
_UNNAMED_CHAT = "原私聊（无可见昵称）"
_LOCATION_INPUT_UNVERIFIED = "无法核对企微位置卡输入框，位置卡未粘贴"
_UNSTARTED_OPENING_RECIPIENT_BLOCKED = "开场尚未认领，收件人待核对"
_RECIPIENT_ALIAS_MISSING = rlog.RECIPIENT_ALIAS_MISSING
_RECOVERED_FLOW_FIRST_DISPATCH = "恢复的流程尚未确认第一段发送"
_RECOVERY_ROUND_CHANGED = "来信、账号或回复配置已变化，停止旧回复"


class _ReplyRoundChanged(Exception):
    """A read-only orchestration veto before the existing sender presses Enter."""


class _RecipientUnverified(Exception):
    pass


class _ExistingComposerPrepared(Exception):
    """The existing sender reached its draft-cleanup stage without pasting."""


_RECIPIENT_WIDTH = {code: code - 0xFEE0 for code in range(0xFF01, 0xFF5F)}


def _recipient_key(name: str) -> str:
    # OCR can omit underscore glyphs or insert spaces. Apply the same matching
    # rules to all saved names so lossy matches cannot hide a duplicate.
    # OCR renders fullwidth ASCII punctuation and digits as halfwidth.
    width_normalized = unicodedata.normalize("NFC", name.translate(_RECIPIENT_WIDTH)).casefold()
    return "".join(character for character in width_normalized
                   if not character.isspace() and character != "_"
                   and unicodedata.category(character) != "Cf"
                   and not ("\ufe00" <= character <= "\ufe0f" or "\U000e0100" <= character <= "\U000e01ef"))


# This full-color patch includes the gap, the rainbow and the external badge.
# Require the exact WeCom rendering instead of guessing from the color or text alone.
_RAINBOW_BADGE_DIGEST = "d482f25c57594d2023a67f601dd51ad51f50580b59d6107c98dd54398264936b"
_RAINBOW = "\U0001f308"


def _han_title_key(value: str) -> str:
    # Compare visually equivalent aliases only for collision detection. This
    # intentionally discards format controls, symbols and combining marks.
    return "".join(character for character in unicodedata.normalize("NFKC", value)
                   if "\u3400" <= character <= "\u9fff")


def _has_rainbow_badge(pixels: bytes, width: int, height: int, right: int, top: int) -> bool:
    left, upper = right + 1, top - 6
    if upper < 0 or upper + 27 > height or left + 66 > width:
        return False
    patch = bytearray()
    for y in range(upper, upper + 27):
        for x in range(left, left + 66):
            offset = 4 * (y * width + x)
            patch.extend(pixels[offset:offset + 3][::-1])
    return sha256(patch).hexdigest() == _RAINBOW_BADGE_DIGEST


def _chat_header_left(pixels: bytes, width: int, left: int, right: int, top: int, bottom: int) -> int | None:
    """Find the light-theme divider between the search pane and the conversation."""
    sidebar = b"\xf7\xf3\xf0"
    divider = b"\xe2\xe1\xdf"
    header = b"\xfa\xf7\xf5"

    def edge_at(x: int, y: int) -> bool:
        offset = (width * y + x) * 4
        return (pixels[offset:offset + 3] == divider
                and all(pixels[offset - shift:offset - shift + 3] == sidebar for shift in (4, 8, 12))
                and all(pixels[offset + shift:offset + shift + 3] == header for shift in (4, 8, 12)))

    rows = (top + (bottom - top) // 6, top + (bottom - top) // 3, bottom - 3)
    edges = [x for x in range(left, right) if all(edge_at(x, y) for y in rows)]
    return edges[0] + 1 if len(edges) == 1 else None


def _chat_pane_left(pixels: bytes, width: int, height: int) -> int | None:
    """会话区左边界：左侧会话列表是浅灰底 (240,243,247)，右侧会话区是 (245,247,250)。

    2026-12-15：窄窗口（右侧客户面板收起，596x620）时按窗口比例切标题会把
    会话列表也算进去，所以这里按像素找真实分界。颜色以 BGR 三元组比较。
    """
    chat_bg = (250, 247, 245)
    rows = (int(height * .02), int(height * .035), int(height * .06))
    for x in range(int(width * .15), int(width * .80)):
        ok = True
        for y in rows:
            for dx in (2, 4, 8, 12):
                offset = (y * width + x + dx) * 4
                if (pixels[offset], pixels[offset + 1], pixels[offset + 2]) != chat_bg:
                    ok = False
                    break
            if not ok:
                break
            offset = (y * width + x - 4) * 4
            blue, green, red = pixels[offset], pixels[offset + 1], pixels[offset + 2]
            if min(red, green, blue) < 220 or (blue, green, red) == chat_bg:
                ok = False
                break
        if ok:
            return x
    return None


def _chat_header_frame() -> tuple[int, str] | None:
    """当前会话标题区（会话区左上角昵称一带）的像素指纹，不认字。

    2026-12-15：开场消息连续三次落到别的会话（点击补丁点进会话列表把会话
    切走了）。发送链路必须在「进会话后」与「粘贴正文前」比对同一块像素：
    变了就中止本次发送（blocked、未发出），绝不把正文发给别人。
    截不到（窗口不在前台/布局异常）返回 None，调用方按旧行为放行。
    """
    from screenshot import grab

    try:
        target = win.find_window()
        hwnd = target["hwnd"] if target and target.get("visible") else 0
        if not hwnd or win.win32gui.GetForegroundWindow() != hwnd:
            return None
        width, height, pixels = grab(hwnd, method="screen")
        if win.win32gui.GetForegroundWindow() != hwnd:
            return None
        left = _chat_pane_left(pixels, width, height)
        if left is None:
            return None
        x2 = min(width, left + 220)
        y1, y2 = int(height * .012), int(height * .08)
        if x2 - left < 80 or y2 - y1 < 10:
            return None
        crop = bytearray()
        for y in range(y1, y2):
            start = (y * width + left) * 4
            crop.extend(pixels[start:start + (x2 - left) * 4])
        return hwnd, sha256(crop).hexdigest()
    except (OSError, ValueError, AttributeError, TypeError):
        return None


def _transcript_box(pixels, width, height):
    """Find the top of the white composer, including when its draft is selected."""
    box = compat.detect_input_box(pixels, width, height)
    if len(pixels) != width * height * 4:
        return box
    # Selection interrupts the white column in the middle of the composer.
    # Its side padding spans the toolbar, the draft and the bottom margin.
    # Follow both edges to avoid treating the selected draft as chat text.
    if box:
        left, top, right, base = box
    else:
        divider = _chat_pane_left(pixels, width, height)
        if divider is None:
            return None
        for base in range(height - 6, max(height - 100, 0), -2):
            start = (base * width + divider) * 4
            row = pixels[start:(base + 1) * width * 4]
            white = bytes(int(min(b, g, r) >= 252) for b, g, r in zip(row[::4], row[1::4], row[2::4]))
            run = re.search(b"\x01{140,}", white)
            if run and run.start() <= 60:
                left, right = divider + run.start(), divider + run.end() - 1
                break
        else:
            return None
        top = base
    def white_at(x, y):
        offset = (y * width + x) * 4
        return min(pixels[offset:offset + 3]) >= 252

    edge = base
    while edge > 0 and white_at(left + 5, edge - 1) and white_at(right - 5, edge - 1):
        edge -= 1
    if base - edge >= 60:
        top = min(top, edge)
    if base - top < 30:
        return None
    return left, top, right, base


def _chat_transcript(hwnd: int, region=None):
    """Capture the transcript and its bounds. Reuse bounds only for exact pixel comparison."""
    from screenshot import encode_png, grab

    try:
        if win.win32gui.GetForegroundWindow() != hwnd:
            return None
        if region is None:
            width, height, pixels = grab(hwnd, method="screen")
            box = _transcript_box(pixels, width, height)
            if win.win32gui.GetForegroundWindow() != hwnd:
                return None
            if not box:
                log("transcript_box_missing", scope="send", width=width, height=height)
                return None
            left, bottom, right, _ = box
            bottom -= 20
            top = max(64, int(height * .10))
            region = (hwnd, width, height, left, top, right, bottom)
        target, width, height, left, top, right, bottom = region
        if target != hwnd or not (0 <= left < right <= width and 0 <= top < bottom <= height):
            return None
        # Read at double size so the Windows recognizer can see short chat bubbles.
        w, h, enlarged = grab(hwnd, scale=2.0, method="screen")
        if ((w, h) != (width * 2, height * 2) or len(enlarged) != w * h * 4
                or win.win32gui.GetForegroundWindow() != hwnd):
            return None
        crop = b"".join(enlarged[(y * w + left * 2) * 4:(y * w + right * 2) * 4]
                        for y in range(top * 2, bottom * 2))
        image = encode_png((right - left) * 2, (bottom - top) * 2, crop)
        return (region, image) if image else None
    except (AttributeError, TypeError, ValueError, OSError):
        return None


def _recipient_heading() -> _RecipientHeading | None:
    """Read the title from the selected, foreground WeCom main window."""
    from screenshot import encode_png, grab

    try:
        target = win.find_window()
        hwnd = target["hwnd"] if target and target.get("visible") else 0
        if not hwnd or win.win32gui.GetForegroundWindow() != hwnd:
            return None
        width, height, pixels = grab(hwnd, method="screen")
        if win.win32gui.GetForegroundWindow() != hwnd:
            return None
        # The title sits just right of the conversation list. Read only its
        # header strip, and require the adjacent green external-contact badge.
        x1, x2 = int(width * .225), int(width * .47)
        y1, y2 = int(height * .01), int(height * .085)
        header_left = _chat_header_left(pixels, width, x1, x2, y1, y2)
        if header_left is not None:
            # On a narrow window the proportional strip crosses the search box
            # and may clip the green badge. Move it into the actual chat pane.
            x1, x2 = header_left, header_left + (x2 - x1)
        ink = []
        badge = []
        for y in range(y1, y2):
            for x in range(x1, x2):
                offset = (width * y + x) * 4
                blue, green, red = pixels[offset:offset + 3]
                high, low = max(red, green, blue), min(red, green, blue)
                if high <= 165 and high - low < 45:
                    ink.append((x, y))
                if green - max(blue, red) >= 22:
                    badge.append(x)
        if not ink or len(badge) < 24:
            return None
        left, right = min(x for x, _ in ink), max(x for x, _ in ink)
        top, bottom = min(y for _, y in ink), max(y for _, y in ink)
        if left <= x1 or right >= x2 - 1 or sum(x > right for x in badge) < 24:
            return None
        if top <= y1 or bottom >= y2 - 1 or left < 2 or top < 2 or right + 2 >= width or bottom + 2 >= height:
            return None
        # Keep OCR input deterministic and only retain dark title pixels.
        # Padding and 3x enlargement help with short, mixed-script names.
        scale, pad_x, pad_y = 3, 34, 39
        w = (right - left + 1) * scale + pad_x + 259
        h = (bottom - top + 1) * scale + 2 * pad_y
        image = bytearray(b"\xff" * (w * h * 4))
        for x, y in ink:
            origin = ((y - top) * scale + pad_y) * w + (x - left) * scale + pad_x
            for row in range(scale):
                pos = (origin + row * w) * 4
                image[pos:pos + 4 * scale] = b"\0" * (4 * scale)
        # Preserve the original grayscale strokes for short Chinese titles that
        # Windows OCR cannot read after binarization. Both crops share one frame.
        gray_margin = 14
        gw = (right - left + 5) * 2 + 2 * gray_margin
        gh = (bottom - top + 5) * 2 + 2 * gray_margin
        gray = bytearray(b"\xff" * (gw * gh * 4))
        nw, nh = right - left + 5 + 2 * gray_margin, bottom - top + 5 + 2 * gray_margin
        native = bytearray(b"\xff" * (nw * nh))
        for y in range(top - 2, bottom + 3):
            for x in range(left - 2, right + 3):
                offset = (width * y + x) * 4
                shade = sum(pixels[offset:offset + 3]) // 3
                native[(y - top + 2 + gray_margin) * nw + x - left + 2 + gray_margin] = shade
                point = ((2 * (y - top + 2) + gray_margin) * gw
                         + 2 * (x - left + 2) + gray_margin) * 4
                pair = bytes((shade, shade, shade, 255)) * 2
                gray[point:point + 8] = pair
                gray[point + gw * 4:point + gw * 4 + 8] = pair
        return (hwnd, encode_png(w, h, image), encode_png(gw, gh, gray), (nw, nh, bytes(native)),
                _has_rainbow_badge(pixels, width, height, right, top))
    except Exception:
        return None


_RECIPIENT_OCR_SCRIPT = r"""
$ErrorActionPreference='Stop'
[Console]::OutputEncoding=[Text.Encoding]::UTF8
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$file=[Windows.Storage.StorageFile,Windows.Storage,ContentType=WindowsRuntime]
$mode=[Windows.Storage.FileAccessMode,Windows.Storage,ContentType=WindowsRuntime]
$stream=[Windows.Storage.Streams.IRandomAccessStream,Windows.Storage.Streams,ContentType=WindowsRuntime]
$decoder=[Windows.Graphics.Imaging.BitmapDecoder,Windows.Graphics.Imaging,ContentType=WindowsRuntime]
$bitmap=[Windows.Graphics.Imaging.SoftwareBitmap,Windows.Graphics.Imaging,ContentType=WindowsRuntime]
$ocr=[Windows.Media.Ocr.OcrEngine,Windows.Foundation,ContentType=WindowsRuntime]
$result=[Windows.Media.Ocr.OcrResult,Windows.Foundation,ContentType=WindowsRuntime]
[Windows.Media.Ocr.OcrLine,Windows.Foundation,ContentType=WindowsRuntime] | Out-Null
[Windows.Media.Ocr.OcrWord,Windows.Foundation,ContentType=WindowsRuntime] | Out-Null
$lang=[Windows.Globalization.Language,Windows.Globalization,ContentType=WindowsRuntime]
$asTask=[System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.IsGenericMethod -and $_.GetParameters().Count -eq 1 -and
    $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
} | Select-Object -First 1
function ReadResult($operation,[Type]$type) {
    $task=$asTask.MakeGenericMethod($type).Invoke($null,@($operation))
    if (-not $task.Wait(2000)) { throw 'OCR timed out' }
    $task.Result
}
$f=ReadResult ($file::GetFileFromPathAsync($env:CITY_RECRUIT_HEADING_IMAGE)) $file
$s=ReadResult ($f.OpenAsync($mode::Read)) $stream
try {
    $d=ReadResult ($decoder::CreateAsync($s)) $decoder
    if ($env:CITY_RECRUIT_BUBBLE_SCALE -eq 'left') {
        # Narrow incoming bubbles are at the left margin. Remove the centered
        # timestamp and the right hand side before checking the exact greeting.
        $transform=[Windows.Graphics.Imaging.BitmapTransform,Windows.Graphics.Imaging,ContentType=WindowsRuntime]::new()
        $bounds=[Windows.Graphics.Imaging.BitmapBounds,Windows.Graphics.Imaging,ContentType=WindowsRuntime]::new()
        $bounds.Width=[uint32][Math]::Min(240,[int]$d.PixelWidth)
        $bounds.Height=$d.PixelHeight
        $transform.Bounds=$bounds
        $im=ReadResult ($d.GetSoftwareBitmapAsync('Bgra8','Ignore',$transform,'IgnoreExifOrientation','DoNotColorManage')) $bitmap
    } elseif ($env:CITY_RECRUIT_BUBBLE_SCALE -eq '3') {
        $transform=[Windows.Graphics.Imaging.BitmapTransform,Windows.Graphics.Imaging,ContentType=WindowsRuntime]::new()
        $transform.ScaledWidth=[uint32]($d.PixelWidth * 1.5)
        $transform.ScaledHeight=[uint32]($d.PixelHeight * 1.5)
        $transform.InterpolationMode='Cubic'
        $im=ReadResult ($d.GetSoftwareBitmapAsync('Bgra8','Ignore',$transform,'IgnoreExifOrientation','DoNotColorManage')) $bitmap
    } else {
        $im=ReadResult ($d.GetSoftwareBitmapAsync()) $bitmap
    }
    try {
        $preferred=$env:CITY_RECRUIT_HEADING_LANGUAGE
        $engine=$ocr::TryCreateFromLanguage($lang::new($preferred))
        if (-not $engine -and $preferred -eq 'en-US') {
            $engine=$ocr::TryCreateFromLanguage($lang::new('zh-Hans-CN'))
        }
        if ($engine) {
            $recognized=ReadResult ($engine.RecognizeAsync($im)) $result
            if ($env:CITY_RECRUIT_HEADING_WORDS -eq '1') {
                $lines=@(foreach ($line in $recognized.Lines) {
                    $first=@($line.Words)[0].BoundingRect
                    @{text=$line.Text; x=$first.X; y=$first.Y; height=$first.Height}
                })
                $dots=@($recognized.Lines.Words | Where-Object { $_.Text -eq [string][char]0xB7 } |
                    ForEach-Object { ,@($_.BoundingRect.X,$_.BoundingRect.Y,$_.BoundingRect.Width,$_.BoundingRect.Height) })
                @{text=$recognized.Text; dots=$dots; lines=$lines} | ConvertTo-Json -Compress -Depth 4
            } else { $recognized.Lines | ForEach-Object { $_.Text } }
        }
    } finally { $im.Dispose() }
} finally { $s.Dispose() }
"""


def _recipient_search_field() -> tuple[int, bytes] | None:
    """Capture only the search field above the conversation list."""
    from screenshot import encode_png, grab

    try:
        target = win.find_window()
        hwnd = target["hwnd"] if target and target.get("visible") else 0
        if not hwnd or win.win32gui.GetForegroundWindow() != hwnd:
            return None
        width, height, pixels = grab(hwnd, method="screen")
        if win.win32gui.GetForegroundWindow() != hwnd:
            return None
        x1, x2 = int(width * .047), int(width * .218)
        y1, y2 = int(height * .032), int(height * .103)
        if x2 <= x1 or y2 <= y1:
            return None
        crop = b"".join(pixels[(y * width + x1) * 4:(y * width + x2) * 4] for y in range(y1, y2))
        return hwnd, encode_png(x2 - x1, y2 - y1, crop)
    except (OSError, ValueError, AttributeError):
        return None


def _read_recipient_ocr(images: tuple[bytes, ...], language: str, *, words: bool = False,
                        enlarge_bubble: bool = False, left_bubbles: bool = False) -> str:
    """Read the first image that yields non-empty text.

    「首个非空即返回」是刻意的安全设计，不要改成「收集全部再择优」：
    首个可读结果同时是冲突检测的基准，如果它指向另一个同名联系人就必须拒绝。
    允许后面的图「补救」，等于给误读放行开了口子（test_bound_recipient_route
    的 test_title_ocr_uses_grayscale_only_after_empty_chinese_read 守着这条）。
    唯一放宽的是：某张图非零退出或超时只跳过这张，不再让整次识别作废。
    """
    try:
        with tempfile.TemporaryDirectory(prefix="city-recruit-heading-") as folder:
            file = Path(folder) / "heading.png"
            env = dict(os.environ, CITY_RECRUIT_HEADING_IMAGE=str(file), CITY_RECRUIT_HEADING_LANGUAGE=language,
                       CITY_RECRUIT_HEADING_WORDS="1" if words else "0",
                       CITY_RECRUIT_BUBBLE_SCALE="left" if left_bubbles else "3" if enlarge_bubble else "")
            ps = Path(os.environ["SystemRoot"]) / "System32/WindowsPowerShell/v1.0/powershell.exe"
            for image in images:
                file.write_bytes(image)
                try:
                    result = subprocess.run(
                        [str(ps), "-NoProfile", "-NonInteractive", "-Command", _RECIPIENT_OCR_SCRIPT],
                        capture_output=True, env=env, timeout=8, creationflags=_CREATE_NO_WINDOW,
                    )
                except subprocess.TimeoutExpired:
                    continue
                if result.returncode:
                    continue
                text = result.stdout.decode("utf-8-sig").strip()
                if text:
                    return text
    except (OSError, KeyError, UnicodeError):
        pass
    return ""


def _recipient_ocr_language(name: str) -> str:
    # Chinese OCR can misread short Latin names and issued remark codes.
    return "en-US" if name.isascii() and re.search(r"[A-Za-z]", name) else "zh-Hans-CN"


def _recipient_ocr_languages(name: str) -> tuple[str, ...]:
    """引擎尝试顺序。中文名先走中文引擎，再兜一次英文引擎。

    实测同一张标题图 zh-Hans-CN 只认出 3 个字且不匹配，en-US 认出 4 个字
    并匹配（城市招聘现场探针 city-title-language-1849）。英文引擎对这类
    小字号、低对比的混合串反而更保守，所以作为兜底而不是首选。
    """
    primary = _recipient_ocr_language(name)
    return (primary,) if primary == "en-US" else (primary, "en-US")


def _recognize_recipient_heading(heading: tuple[int, bytes] | _RecipientHeading, name: str) -> str:
    return _read_recipient_ocr(heading[1:2] if name.isascii() else heading[1:3], _recipient_ocr_language(name))


def _read_native_title_words(raster: _TitleRaster, language: str = "zh-Hans-CN") -> tuple[str, list]:
    from screenshot import encode_png

    width, height, pixels = raster
    bgra = b"".join(bytes((shade, shade, shade, 255)) for shade in pixels)
    try:
        result = json.loads(_read_recipient_ocr((encode_png(width, height, bgra),), language, words=True))
        return result["text"], result["dots"]
    except (ValueError, TypeError, KeyError):
        return "", []


def _title_glyph_is_wave(raster: _TitleRaster, rect: list) -> bool:
    width, height, pixels = raster
    try:
        x1, y1, w, h = (int(value) for value in rect)
    except (TypeError, ValueError, OverflowError):
        return False
    if not (0 <= x1 <= width - w and 0 <= y1 <= height - h and 6 <= w <= 42 and 2 <= h <= 18):
        return False
    ink = [(x, y) for y in range(y1, y1 + h) for x in range(x1, x1 + w) if pixels[y * width + x] < 160]
    if not ink:
        return False
    left, right = min(x for x, _ in ink), max(x for x, _ in ink)
    top, bottom = min(y for _, y in ink), max(y for _, y in ink)
    w, h = right - left + 1, bottom - top + 1
    if not (w >= 6 and h >= 2 and 2 * h <= w <= 5 * h):
        return False
    centers = []
    for x in range(left, right + 1):
        weights = [max(160 - pixels[y * width + x], 0) for y in range(top, bottom + 1)]
        total = sum(weights)
        if not total:
            return False
        centers.append(sum(y * weight for y, weight in enumerate(weights)) / total)
    middle = w // 2
    peak = min(centers[1:middle + 1])
    trough = max(centers[middle:-1])
    minimum = .20 * (h - 1)
    return min(centers[0] - peak, trough - peak, trough - centers[-1]) >= minimum


def _has_disputed_title_glyph(name: str) -> bool:
    return not name.isascii() and _recipient_key(name).count("~") == 1


def _verified_recipient_heading(heading: _RecipientHeading | None, name: str,
                                store: Store, account: str, cid: str) -> bool:
    if not heading:
        return False
    expected = _recipient_key(name)
    if not expected:
        return False
    # 首个非空结果仍作为冲突检测基准：如果它指向另一个同名联系人，必须拒绝，
    # 不能因为后面的灰度图「能读对」就放行（见 test_bound_recipient_route 的
    # 同名联系人用例）。提高通过率只能发生在冲突检测之后。
    primary = _recipient_key(_recognize_recipient_heading(heading, name))
    rainbow_visible = len(heading) == 5 and heading[4]
    if rainbow_visible or _RAINBOW in expected:
        if not rainbow_visible or expected.count(_RAINBOW) != 1 or not expected.endswith(_RAINBOW):
            return False
        base = expected.removesuffix(_RAINBOW)
        if not base or _han_title_key(base) != base or not account or _recipient_account(store) != account:
            return False
        names = _recipient_names(store)
        other = _recipient_other(account, cid)
        if not names or not other or names[2].get(expected) != {other}:
            return False
        if any(owners - {other} for key, owners in names[2].items() if _han_title_key(key) == base):
            return False
        if primary == base:
            return True
        # Do not override a primary result that identifies a different contact.
        if names[2].get(primary, set()) - {other}:
            return False
        native, _ = _read_native_title_words(heading[3], _recipient_ocr_language(name))
        return _recipient_key(native) == base
    if primary == expected:
        return True
    if len(heading) < 4:
        return False
    if primary and not name.isascii():
        names = _recipient_names(store, allow_missing_remarks=True)
        other = _recipient_other(account, cid)
        if names and other and names[2].get(expected) == {other}:
            if names[2].get(primary, set()) - {other}:
                return False
            # 灰度图是 2x 放大的原笔画，比二值化图更准。中文引擎读不出时补一次
            # 英文引擎（现场探针证明同一张图 en-US 能读对而 zh 读错）。
            if any(_recipient_key(_read_recipient_ocr((heading[2],), language)) == expected
                   for language in _recipient_ocr_languages(name)):
                return True
    recognized, dots = _read_native_title_words(heading[3], _recipient_ocr_language(name))
    native = _recipient_key(recognized)
    if native == expected:
        return True
    # Verify the exact disputed tilde glyph and exclude competing aliases.
    if not _has_disputed_title_glyph(name) or native != expected.replace("~", "·") or len(dots) != 1:
        return False
    if not _title_glyph_is_wave(heading[3], dots[0]):
        return False
    names = _recipient_names(store, allow_missing_remarks=True)
    other = _recipient_other(account, cid)
    if not names or not other or names[2].get(expected) != {other}:
        return False
    return all(not (names[2].get(expected.replace("~", glyph), set()) - {other})
               for glyph in "·・∼∽≈﹏﹋∿˷⁓〜-−一ー")


_RECIPIENT_VERDICT_VERIFIED = "verified"
_RECIPIENT_VERDICT_UNREADABLE = "unreadable"
_RECIPIENT_VERDICT_MISREAD = "misread"
_RECIPIENT_VERDICT_CONFLICT = "conflict"

# 长名字（备注通常是「松下11/30覃伟」这种混合串）OCR 常见错一两个字，
# 相似度到这个程度按「认错字」处理。短名字不套用：2~3 个字错一个字很可能
# 就是另一个人（张伟/张玮），宁可拦下来。
_RECIPIENT_MISREAD_RATIO = .75
_RECIPIENT_MISREAD_MIN_LENGTH = 5


def _recipient_heading_close_enough(primary: str, expected: str) -> bool:
    """判断 OCR 结果是不是「同一个名字认错字」，而不是另一个人。"""
    if not primary or not expected or len(expected) < _RECIPIENT_MISREAD_MIN_LENGTH:
        return False
    return difflib.SequenceMatcher(None, primary, expected).ratio() >= _RECIPIENT_MISREAD_RATIO


def _recipient_heading_verdict(heading: _RecipientHeading | None, name: str,
                               store: Store, account: str, cid: str) -> str:
    """判定当前窗口标题与目标收件人的关系，把「读不出」和「读成别人」分开。

    这里的前提是：收件人已经从本地库确认过——备注/昵称由内存密钥解密出来的
    user.db 读取，_resolve_recipient 只在该名字在全库唯一时才返回搜索词。
    也就是说「进错会话」的风险在搜索阶段就已经被库约束住了，OCR 只是二次确认。

    因此：
      verified    OCR 读出来且匹配，最理想
      unreadable  OCR 什么都没读出来（二值化/灰度/native 全空）
      misread     读出来了但不匹配，且是长名字认错字（相似度够高）
      conflict    指向另一个联系人，或是一个完全陌生的短名字 —— 必须阻断

    只有 conflict 阻断。真正的落点由发送后回读 message.db 把关
    （send._find_new_sent 用 sender_id + 内容匹配确认新消息落在哪个
    conversation_id）。把不可靠的 OCR 当硬闸门，只会让正常客户消息被
    held 永久挂起。
    """
    if _verified_recipient_heading(heading, name, store, account, cid):
        return _RECIPIENT_VERDICT_VERIFIED
    if not heading:
        return _RECIPIENT_VERDICT_UNREADABLE
    expected = _recipient_key(name)
    primary = _recipient_key(_recognize_recipient_heading(heading, name))
    if not primary:
        return _RECIPIENT_VERDICT_UNREADABLE
    names = _recipient_names(store, allow_missing_remarks=True)
    other = _recipient_other(account, cid)
    if names and other and names[2].get(primary, set()) - {other}:
        return _RECIPIENT_VERDICT_CONFLICT
    if _recipient_heading_close_enough(primary, expected):
        return _RECIPIENT_VERDICT_MISREAD
    return _RECIPIENT_VERDICT_CONFLICT


@contextmanager
def _check_recipient_at_enter(enabled, check, *, before_paste=None, list_navigation=None, select_row=None):
    """Gate existing input events on the current recipient."""
    if not enabled:
        yield
        return
    tap = win.tap
    hotkey = win.hotkey

    def checked_tap(key: str) -> None:
        if key == "enter" and not check():
            raise _RecipientUnverified
        if key == "enter" and select_row and select_row():
            return
        tap(key)

    def checked_hotkey(*keys: str) -> None:
        if list_navigation and list_navigation() and keys in (("ctrl", "f"), ("ctrl", "a"), ("ctrl", "v")):
            return
        if keys == ("ctrl", "v") and not before_paste():
            raise _RecipientUnverified
        hotkey(*keys)

    win.tap = checked_tap
    if before_paste:
        win.hotkey = checked_hotkey
    try:
        yield
    finally:
        win.tap = tap
        if before_paste:
            win.hotkey = hotkey


def _recipient_guard_enabled(cid: str) -> bool:
    if not cid.startswith("S:"):
        return False
    return bool(_guard_recipient or _recipient_binding_enabled)


def _recipient_unchanged(store: Store, cid: str) -> bool:
    """Check a captured recipient even when the general title guard is disabled.

    2026-12-08：标题「认字」整条路线已废弃，见
    docs/收件人核验-OCR路线废弃-20261208.md。这里只剩一条纯像素事实——标题帧没换。
    原写法是 `_recipient_heading() == proof[1]`，截不到标题时左侧是 None，
    恒不等于 proof[1]，于是位置卡和素材发送在「标题读不出」时一律被拦，
    表现就是客户问到地址了、位置卡发不出去。
    """
    proof = _recipient_proof
    if _recipient_cursor_frame and _chat_header_frame() != _recipient_cursor_frame:
        return False
    if not proof:
        return not _recipient_guard_enabled(cid) or not _recipient_ocr_enabled
    # Cursor verification can prove the original chat without capturing a
    # heading. A later readable heading cannot be compared with a missing one.
    if _recipient_cursor_frame and proof[1] is None:
        return proof[0] == cid
    current = _recipient_heading()
    return proof[0] == cid and (current is None or current == proof[1])


def _special_recipient_name(name: str) -> bool:
    name = name.strip()
    return bool(name) and any(
        not character.isalnum() or character in "\u115f\u1160\u3164\uffa0"
        for character in name
    )


def _needs_exact_recipient_heading(store: Store, peer: str, name: str) -> bool:
    if _special_recipient_name(name):
        return True
    if peer:
        try:
            nickname = store.contacts().get(peer)
            return isinstance(nickname, str) and _special_recipient_name(nickname)
        except (OSError, sqlite3.Error, AttributeError, TypeError):
            pass
    return False


def _search_has_competitor(peer: str, term: str, owners: dict, session_aliases) -> bool:
    key = _recipient_search_key(term) or _recipient_search_signature(term)

    def competes(alias: str) -> bool:
        return key in _recipient_search_key(alias) or key in _recipient_search_signature(alias)

    return (any(ids - {peer} and competes(alias) for alias, ids in owners.items())
            or any(owner != peer and competes(alias) for alias, owner in session_aliases))


def _search_owners(store, peer, names):
    """A WeChat directory mirror is not a second WeCom recipient. Keep every independent owner."""
    contacts, remarks, owners = names
    nickname = contacts.get(peer)
    if not nickname:
        return owners
    key = _recipient_key(nickname)
    if len(owners.get(key, ())) != 2 or peer not in owners[key]:
        return owners
    mirror = next(iter(owners[key] - {peer}))
    if not mirror or mirror in remarks or contacts.get(mirror) != nickname:
        return owners
    try:
        with closing(store._conn("user.db")) as db:
            linked = db.execute("""SELECT 1 FROM user_table u
                JOIN wechat_contactV1 w ON w.wxid=u.unionid
                WHERE u.id=? AND w.wxid=? AND u.name=? AND w.name=u.name
                  AND NOT EXISTS (SELECT 1 FROM user_table x WHERE x.id=w.wxid
                                  OR (x.unionid=w.wxid AND x.id<>u.id))
                LIMIT 2""", (peer, mirror, nickname)).fetchall()
    except (AttributeError, OSError, TypeError, sqlite3.Error):
        return owners
    return {**owners, key: {peer}} if len(linked) == 1 else owners


def _search_needs_cursor(store: Store, account: str, peer: str, term: str) -> bool:
    """Search can also select a different contact's remark or a group title."""
    # Even a unique emoji can leave the previous chat open. Short queries also
    # match initials and phone digits which are absent from the alias index.
    key = _recipient_search_key(term)
    if not _opening_recovery_term_safe(key) or key.isnumeric():
        return True
    names = _recipient_names(store, allow_missing_remarks=True)
    if names is None:
        return True
    try:
        sessions = store.sessions(limit=-1, with_names=False)
        return _search_has_competitor(peer, term, _search_owners(store, peer, names), _session_aliases(account, sessions))
    except (OSError, sqlite3.Error, AttributeError, TypeError):
        return True


def _fresh_cursors(store: Store, account: str) -> dict:
    try:
        refresh_store(store)
        if _opening_account_matches(store, account):
            return recipient_locator.cursor_snapshot(store)
    except (OSError, RuntimeError, sqlite3.Error, AttributeError):
        pass
    return {}


def _only_target_opened(before: dict, after: dict, cid: str) -> bool:
    if cid not in after or after[cid][2] != 0 or not recipient_locator.advanced(before, after, cid):
        return False
    return all(other in after and not recipient_locator.advanced(before, after, other)
               and after[other][2] >= previous[2] for other, previous in before.items() if other != cid)


def _unread_badges(width: int, height: int, pixels: bytes, divider: int) -> list[tuple[int, int]]:
    """Locate red counters along the avatar column, excluding the app navigation rail."""
    bands = []
    for y in range(60, height - 12):
        red = []
        for x in range(divider // 3, divider // 2):
            offset = (y * width + x) * 4
            b, g, r = pixels[offset:offset + 3]
            if r >= 220 and g < 120 and b < 120 and abs(g - b) < 45:
                red.append(x)
        if len(red) < 3:
            continue
        if not bands or y - bands[-1][-1][0] > 2:
            bands.append([])
        bands[-1].append((y, min(red), max(red)))
    badges = []
    for band in bands:
        left, right = min(row[1] for row in band), max(row[2] for row in band)
        top, bottom = band[0][0], band[-1][0]
        if 8 <= bottom - top <= 26 and 9 <= right - left <= 38:
            badges.append(((left + right) // 2, (top + bottom) // 2))
    return badges


def _unread_time_row(rows, cid, badges, hwnd, divider, *, frame=None, previews=None, exact_clock=False):
    """Locate a visible row when other unread chats are muted or outside the viewport."""
    from screenshot import encode_png, grab

    timestamps = {key: stamp for _, stamp, key in rows}
    stamp = timestamps.get(cid, 0)
    now = time.time()
    if not stamp or not 0 <= now - stamp < 86400:
        return None
    if sum(value // 60 == stamp // 60 for value in timestamps.values()) != 1:
        return None
    width, height, pixels = frame or grab(hwnd, scale=2.0, method="screen")
    age = int((now - stamp) // 60)
    # A fixed HH:MM label occupies only the right edge. The wider relative-time
    # crop can join the last characters of the preview to the clock.
    right = divider * 2
    left = right - (104 if age >= 60 else 148)
    if left <= 0 or right >= width or win.win32gui.GetForegroundWindow() != hwnd:
        return None
    column = b"".join(pixels[(y * width + left) * 4:(y * width + right) * 4] for y in range(height))
    # The timestamp is light gray on a gray background, next to the preview.
    # Darken its strokes without including the conversation title in the crop.
    contrast = bytes(max(0, min(255, (value - 155) * 3)) for value in range(256))
    image = encode_png(right - left, height, column.translate(contrast))
    clock = time.strftime("%H:%M", time.localtime(stamp)).lstrip("0")
    labels = {clock}
    unique_age = age < 60 and sum(int((now - value) // 60) == age for value in timestamps.values()) == 1
    if unique_age:
        labels.add("刚刚" if age == 0 else f"{age}分钟前")
    for language in (("zh-Hans-CN", "en-US") if age < 60 else ("en-US",)):
        result = _read_recipient_ocr((image,), language, words=True)
        if not result:
            continue
        matches = []
        for line in json.loads(result)["lines"]:
            value = "".join(line["text"].split()).replace("：", ":").lstrip("0")
            y = int(line["y"]) // 2
            if not 60 <= y < height // 2 - 32:
                continue
            # For a read row, a missing colon is only a navigation hint.
            # The two original times and messages must still match in chat.
            if exact_clock and value != clock:
                continue
            if age >= 60 and value == clock.replace(":", "") and (badges or len(rows) == 1):
                value = clock
            if value not in labels and not (badges and unique_age and age > 0
                                             and re.fullmatch(rf"{age}分[.．'·]?\D{{0,2}}", value)):
                continue
            # Some clients place time on line two, below the avatar counter.
            if previews is not None:
                # The clock sits beside either the preview or the name above it.
                matches.extend(point for point in previews
                               if abs(point[1] - y) <= 4 or 12 <= point[1] - y <= 35)
            elif badges:
                matches.extend((x, center) for x, center in badges if -10 <= y - center <= 38)
            else:
                matches.append((divider * 2 // 5, y))
        if matches:
            return matches[0] if len(matches) == 1 else None
    log("unread_time_unmatched", scope="send", age_minutes=age, badges=len(badges))
    return None


def _unread_preview_row(preview, badges, hwnd, divider):
    """Use short text only within the visible list. Never search the account for a greeting."""
    if not badges:
        return None
    preview = "".join(preview.split()).lower()
    greeting = preview.startswith(("我已经添加了你", "我已添加你为好友"))
    if not greeting and not 1 <= len(preview) <= 12:
        return None
    from screenshot import encode_png, grab

    width, height, pixels = grab(hwnd, scale=2.0, method="screen")
    left, right = (min(x for x, _ in badges) + 10) * 2, (divider - 52) * 2
    if not 0 < left < right < width or win.win32gui.GetForegroundWindow() != hwnd:
        return None
    column = b"".join(pixels[(y * width + left) * 4:(y * width + right) * 4] for y in range(height))
    image = encode_png(right - left, height, column)
    result = _read_recipient_ocr((image,), "zh-Hans-CN", words=True)
    if not result:
        return None
    hits = []
    for line in json.loads(result)["lines"]:
        text = "".join(line["text"].split()).lower()
        if text == preview or (greeting and text.startswith(preview[:7])):
            hits.append(int(line["y"]) // 2)
    if len(hits) != 1:
        return None
    matches = [(x, y) for x, y in badges if 15 <= hits[0] - y <= 38]
    return matches[0] if len(matches) == 1 else None


def _history_day(stamp):
    """Only today and yesterday have unambiguous, supported WeCom time labels."""
    now = time.time()
    if not stamp or stamp > now:
        return None
    days = (datetime.fromtimestamp(now).date() - datetime.fromtimestamp(stamp).date()).days
    return days if days in (0, 1) else None


def _timed_job_question(store, account, cid, mid):
    """Recover a repeated question only when its own minute and previous reply are verifiable."""
    peer = _recipient_other(account, cid)
    if not peer or _recipient_account(store) != account:
        return None
    try:
        with closing(store._conn("message.db")) as db:
            rows = db.execute("""SELECT message_id,send_time,CAST(sender_id AS TEXT),content_type,content
                FROM message_table WHERE conversation_id=? AND content_type IS NOT 1011
                ORDER BY send_time DESC,message_id DESC LIMIT 3""", (cid,)).fetchall()
            if len(rows) < 2 or str(rows[0][0]) != str(mid) or rows[0][2] != peer:
                return None
            latest, previous = rows[:2]
            if latest[3] not in (0, 2, 573) or previous[3] not in (0, 2, 573):
                return None
            question = _bubble_line(_read_message_text(latest[4], latest[3]))
            acknowledgment = ""
            if question in ("你好", "您好") and previous[2] == peer and len(rows) == 3:
                # A returning contact may have acknowledged the previous answer.
                # Require that exact exchange in addition to the new minute.
                acknowledgment = _bubble_line(_read_message_text(previous[4], previous[3]))
                previous = rows[2]
                if (acknowledgment not in ("好", "好的", "收到", "可以")
                        or not 0 <= _to_ts(rows[1][1]) - _to_ts(previous[1]) <= 300):
                    return None
            if previous[2] != account or previous[3] not in (0, 2, 573):
                return None
            stamp, prior = _to_ts(latest[1]), _to_ts(previous[1])
            reply = _bubble_line(_read_message_text(previous[4], previous[3]))
            now = time.time()
            if (not prior or now - stamp < 3600 or _history_day(stamp) is None
                    or not 16 <= len(reply) <= 500 or re.search(r"\d{7}", reply)):
                return None
            if acknowledgment:
                if _history_day(stamp) != 0 or not 600 <= stamp - prior < 7 * 86400:
                    return None
            elif (not re.fullmatch(r"[\u4e00-\u9fff]{4,18}", question) or not _JOB_QUESTION.search(question)
                    or not 600 <= stamp - prior < 7200 or time.localtime(prior)[:3] != time.localtime(stamp)[:3]):
                return None
            minute = stamp - stamp % 60
            if db.execute("""SELECT 1 FROM message_table WHERE conversation_id<>?
                    AND ((send_time>=? AND send_time<?) OR (send_time>=? AND send_time<?)) LIMIT 1""",
                    (cid, minute, minute + 60, minute * 1000, (minute + 60) * 1000)).fetchone():
                return None
            return str(mid), prior, stamp, reply, question, str(previous[0]), acknowledgment, "job"
    except (AttributeError, OSError, TypeError, ValueError, sqlite3.Error):
        return None


def _dated_chat_lines(visible, stamp):
    """Accept yesterday only at an explicitly dated target minute."""
    lines = ["".join(line.split()).replace("：", ":") for line in visible.splitlines() if line.strip()]
    day = _history_day(stamp)
    if day == 0:
        return lines
    if day != 1:
        return []
    clock = time.strftime("%H:%M", time.localtime(stamp)).lstrip("0")
    if not any(line in ("昨天" + clock, "昨天" + clock.replace(":", "")) for line in lines):
        return []
    return [re.sub(r"^昨天(?=\d{1,2}:?\d{2}$)", "", line) for line in lines]


def _visible_timed_question(store, cid, pair, visible, frame=None, selected_row=None):
    """Require the exact time and question immediately after a unique part of our own reply."""
    from difflib import SequenceMatcher

    _, _, stamp, reply, question, previous_id, acknowledgment, _ = pair
    clock = time.strftime("%H:%M", time.localtime(stamp)).lstrip("0")
    lines = [_bubble_line(line) for line in _dated_chat_lines(visible, stamp)]
    if len(lines) < 3:
        return False
    if acknowledgment:
        if lines[-3:] != [acknowledgment, clock, question] or lines.count(clock) != 1:
            return False
    elif lines[-2:] != [clock, question] or lines.count(clock) != 1:
        if not frame or not selected_row or not selected_row():
            return False
        # A compact clock is only usable if a second reader recovers the exact
        # minute on this same frame. A different numeric minute is a veto.
        clock_text = lines[-2]
        if re.fullmatch(r"\d{1,2}:?\d{2}", clock_text) and clock_text.replace(":", "") != clock.replace(":", ""):
            return False
        enlarged = _read_recipient_ocr((frame,), "zh-Hans-CN", enlarge_bubble=True)
        other = [_bubble_line(line) for line in _dated_chat_lines(enlarged, stamp)]
        if lines[-1] != question and (not other or other[-1] != question):
            log("timed_question_unmatched", scope="send", check="question", last_size=len(lines[-1]),
                enlarged_size=len(other[-1]) if other else 0)
            return False
        numbers = _read_recipient_ocr((frame,), "en-US")
        clocks = ["".join(line.split()) for line in numbers.splitlines()
                  if re.fullmatch(r"\d{1,2}:\d{2}", "".join(line.split()))]
        if clocks[-1:] != [clock] or clocks.count(clock) != 1:
            log("timed_question_unmatched", scope="send", check="clock", clocks=len(clocks))
            return False
    before = "".join(lines[:-3] if acknowledgment else lines[:-2])[-len(reply)-4:]
    match = SequenceMatcher(None, reply, before, autojunk=False).find_longest_match()
    piece = reply[match.a:match.a + match.size]
    if len(re.findall(r"[\u4e00-\u9fff]", piece)) < 16:
        log("timed_question_unmatched", scope="send", check="previous", size=len(piece))
        return False
    try:
        with closing(store._conn("message.db")) as db:
            hits = db.execute("""SELECT conversation_id,message_id FROM message_table
                WHERE instr(CAST(content AS BLOB),?)>0 LIMIT 2""", (piece.encode(),)).fetchall()
        return len(hits) == 1 and hits[0][0] == cid and str(hits[0][1]) == previous_id
    except (AttributeError, OSError, TypeError, ValueError, sqlite3.Error):
        return False


def _last_incoming_line(frame):
    """Isolate a final left-aligned text line from a preceding map on the same capture."""
    decoded = _transcript_rgb(frame)
    if not decoded:
        return ""
    from screenshot import encode_png
    raw, width, height = decoded
    stride = width * 3 + 1
    # The transcript is already doubled. Look for a single line separated
    # from a previous bubble by a clear gap. Do not scan past a later line.
    top = bottom = None
    left = width
    for row in range(height - 1, max(0, height - 144), -1):
        offset = row * stride
        ink = re.search(b"[\x00-\x80]{2,}", raw[offset + 2:offset + stride:3])
        if ink:
            if bottom is None:
                bottom = row
            top = row
            left = min(left, ink.start())
        elif top is not None and top - row >= 12:
            break
    if top is None or not 6 <= left <= 48 or not 14 <= bottom - top <= 36:
        return ""
    start, end = max(0, top - 10), min(height, bottom + 11)
    pixels = bytearray(width * (end - start) * 4)
    # ClearType shifts the three color planes horizontally. Keep one plane
    # intact instead of merging neighboring strokes on this narrow line.
    gray = b"".join(raw[row * stride + 3:(row + 1) * stride:3] for row in range(start, end))
    pixels[::4] = pixels[1::4] = pixels[2::4] = gray
    image = encode_png(width, end - start, bytes(pixels))
    return _read_recipient_ocr((image,), "zh-Hans-CN")


def _same_job_clauses(store, cid, anchor, visible):
    """Check distinct original clauses in order if OCR added map symbols or spaces."""
    mid, term = anchor
    try:
        with closing(store._conn("message.db")) as db:
            record = db.execute("""SELECT content,content_type,message_id FROM message_table
                WHERE conversation_id=? AND content_type<>1011
                ORDER BY send_time DESC,message_id DESC LIMIT 1""", (cid,)).fetchone()
            if not record or str(record[2]) != mid:
                return False
            original = _bubble_line(_read_message_text(record[0], record[1]))
            if _job_question_clause(original) != term:
                return False
            parts = re.split("[，,]", original)
            if len(parts) < 2 or min(len(parts[0]), len(parts[-1])) < 4:
                return False
            lines = [re.sub(r"[^\u4e00-\u9fff]", "", line) for line in visible.splitlines() if line.strip()]
            text = "".join(parts)
            screen = "".join(lines)
            endings = ["".join(lines[-n:]) for n in range(1, min(3, len(lines)) + 1)]
            if text not in endings or screen.count(text) != 1:
                # The highlighted search term may lose one glyph. Require two
                # further intact clauses, independently unique in the message
                # history. Never accept a substitution or a different suffix.
                suffix = "".join(parts[1:])
                if (len(parts) >= 3 and term == parts[0] and len(term) >= 8 and len(suffix) >= 10
                        and screen.count(suffix) == 1 and any(
                            text[:i] + text[i+1:] in endings for i in range(len(term)))):
                    matches = db.execute("""SELECT conversation_id,message_id FROM message_table
                        WHERE instr(CAST(content AS BLOB),?)>0 AND instr(CAST(content AS BLOB),?)>0 LIMIT 2""",
                        (parts[1].encode(), parts[-1].encode())).fetchall()
                    if len(matches) == 1 and matches[0][0] == cid and str(matches[0][1]) == mid:
                        log("job_clauses_confirmed", scope="send", check="unique_suffix")
                        return True
                log("job_clauses_unmatched", scope="send", first=parts[0] in "".join(lines),
                    last=parts[-1] in "".join(lines), sizes=[len(line) for line in lines[-3:]])
                return False
            hits = db.execute("""SELECT conversation_id,message_id FROM message_table
                WHERE instr(CAST(content AS BLOB),?)>0 AND instr(CAST(content AS BLOB),?)>0 LIMIT 2""",
                (parts[0].encode(), parts[-1].encode())).fetchall()
            return len(hits) == 1 and hits[0][0] == cid and str(hits[0][1]) == mid
    except (AttributeError, OSError, TypeError, ValueError, sqlite3.Error):
        return False


def _opening_clock_pair(store, account, cid):
    """Bind a read greeting to two clocks or a single unique new-contact event."""
    peer = _recipient_other(account, cid)
    if not peer or _recipient_account(store) != account:
        return None

    def declined(check):
        # Keep evidence of the first failed check without logging private content.
        diagnostics = vars(store).setdefault("_opening_pair_checks", {})
        if diagnostics.get(cid) != check:
            diagnostics[cid] = check
            log("opening_pair_ineligible", scope="send", check=check, message_id=str(latest[0]))
        return None

    try:
        database = store._conn("message.db")
        if database is None:
            return None
        with closing(database):
            rows = database.execute("""SELECT message_id,send_time,CAST(sender_id AS TEXT),content_type,content
                FROM message_table WHERE conversation_id=? AND content_type IS NOT 1011
                ORDER BY send_time DESC,message_id DESC LIMIT 3""", (cid,)).fetchall()
            if len(rows) != 2 or any(row[2] != peer or row[3] not in (0, 2, 573) for row in rows):
                return None
            latest, first = rows
            start, end = _to_ts(first[1]), _to_ts(latest[1])
            now = time.time()
            same_minute = start // 60 == end // 60
            if (not start or (end - start < 600 and not same_minute) or now - end < 3600 or _history_day(end) is None
                    or time.localtime(start)[:3] != time.localtime(end)[:3]):
                return None
            greeting = _read_message_text(first[4], first[3]).strip()
            reply = _read_message_text(latest[4], latest[3]).strip()
            if (not greeting.startswith(("我已经添加了你", "我已添加你为好友"))
                    or not re.fullmatch(r"[\u4e00-\u9fff]{1,6}[！!。？?]?", reply)):
                return None
            minute = end - end % 60
            if same_minute:
                # A short, common follow-up cannot identify a peer. Bind to the
                # unique friend event, and require the exact system tip in chat.
                if reply not in ("你好", "您好") or end <= start:
                    return None
                sessions = store.sessions(limit=-1)
                session_name = next((str(entry.get("name") or "").strip()
                                     for entry in sessions if entry.get("id") == cid), "")
                name = store.contacts().get(peer, "").strip() or session_name
                if not re.fullmatch(r"[\u4e00-\u9fff]{2,10}", name):
                    return declined("missing_name")
                names = _recipient_names(store, allow_missing_remarks=True)
                if not names:
                    return declined("directory")
                owners = set(names[2].get(_recipient_key(name), ()))
                owners.update(owner for alias, owner in _session_aliases(account, sessions)
                              if _recipient_key(alias) == _recipient_key(name))
                namesakes = owners - {peer}
                if owners != {peer}:
                    # A name shared with an older contact may only navigate a
                    # fresh event backed by an independent, unique system record.
                    events = database.execute("""SELECT conversation_id,send_time FROM message_table
                        WHERE content_type=1011 AND ((send_time>=? AND send_time<?)
                        OR (send_time>=? AND send_time<?)) LIMIT 2""",
                        (minute, minute + 60, minute * 1000, (minute + 60) * 1000)).fetchall()
                    if (peer not in owners or len(events) != 1 or events[0][0] != cid
                            or not 0 <= start - _to_ts(events[0][1]) <= 5):
                        return declined("name_conflict")
                rivals = database.execute("""SELECT content,content_type,CAST(sender_id AS TEXT) FROM message_table
                    WHERE conversation_id<>? AND content_type IN (0,2,573)
                    AND ((send_time>=? AND send_time<?) OR (send_time>=? AND send_time<?))""",
                    (cid, minute, minute + 60, minute * 1000, (minute + 60) * 1000))
                for raw, kind, sender in rivals:
                    if sender in namesakes:
                        return declined("namesake_active")
                    text = _read_message_text(raw, kind).strip()
                    if not text or text.startswith(("我已经添加了你", "我已添加你为好友")):
                        return declined("unreadable_rival" if not text else "another_friend_event")
                return str(latest[0]), start, end, greeting, reply, name
            # Refuse a visible minute shared with any other chat, even a muted one.
            if database.execute("""SELECT 1 FROM message_table WHERE conversation_id<>?
                    AND ((send_time>=? AND send_time<?) OR (send_time>=? AND send_time<?)) LIMIT 1""",
                    (cid, minute, minute + 60, minute * 1000, (minute + 60) * 1000)).fetchone():
                return None
            return str(latest[0]), start, end, greeting, reply
    except (AttributeError, OSError, ValueError, TypeError, sqlite3.Error):
        return None


def _selected_opening_row(store, cid, pair, hwnd, point):
    """Both minutes must belong exclusively to this chat and its exact row must be selected."""
    if not point or not hwnd:
        return False
    try:
        with closing(store._conn("message.db")) as db:
            for stamp in pair[1:3]:
                minute = stamp - stamp % 60
                if db.execute("""SELECT 1 FROM message_table WHERE conversation_id<>?
                        AND ((send_time>=? AND send_time<?) OR (send_time>=? AND send_time<?)) LIMIT 1""",
                        (cid, minute, minute + 60, minute * 1000, (minute + 60) * 1000)).fetchone():
                    return False
        return _active_preview_row(hwnd, point)
    except (AttributeError, TypeError, ValueError, sqlite3.Error):
        return False


def _active_preview_row(hwnd, point):
    try:
        from screenshot import grab
        width, height, pixels = grab(hwnd, method="screen")
        divider = _chat_pane_left(pixels, width, height)
        x, y = point
        if (not divider or x != divider * 2 // 5 or not 60 <= y < height - 10
                or win.win32gui.GetForegroundWindow() != hwnd):
            return False
        # Exclude the avatar and scrollbar. A hover or a badge cannot fill the
        # whole preview band with WeCom's blue active-row background.
        start, end = divider // 2, divider - 12
        if end - start < 60:
            return False
        for row in (y - 3, y, y + 3):
            offset = (row * width + start) * 4
            strip = pixels[offset:offset + (end - start) * 4]
            active = sum(b >= 205 and b - g >= 45 and g - r >= 20
                         for b, g, r in zip(strip[::4], strip[1::4], strip[2::4]))
            if active < (end - start) * .65:
                return False
        return True
    except (ImportError, OSError, AttributeError, TypeError, ValueError, sqlite3.Error):
        return False


def _transcript_rgb(frame):
    """Decode the original immutable RGB capture for secondary visual checks."""
    import struct
    import zlib

    # _chat_transcript uses screenshot.encode_png (one RGB IDAT, zero filters).
    if not frame or frame[:8] != b"\x89PNG\r\n\x1a\n" or frame[37:41] != b"IDAT":
        return None
    width, height = struct.unpack(">II", frame[16:24])
    if not (520 <= width <= 5000 and 200 <= height <= 5000):
        return None
    stride = width * 3 + 1
    try:
        raw = zlib.decompress(frame[41:41 + int.from_bytes(frame[33:37], "big")])
    except zlib.error:
        return None
    if len(raw) != height * stride or any(raw[::stride]):
        return None
    return raw, width, height


def _transcript_bands(raw, width, height):
    """Separate visible text lines at the whitespace between their baselines."""
    stride = width * 3 + 1
    bands = []
    for y in range(height):
        row = raw[y * stride + 2:(y + 1) * stride:3]
        ink = re.search(b"[\x00-\xcf]{2}", row)
        if not ink:
            continue
        left, right = ink.start(), width - re.search(b"[\x00-\xcf]{2}", row[::-1]).start()
        if not bands or y - bands[-1][3] > 4:
            bands.append([left, y, right, y])
        else:
            first, top, last, _ = bands[-1]
            bands[-1] = [min(first, left), top, max(last, right), y]
    return bands


def _dated_transcript(frame, pair, original):
    """Read time labels and message lines separately from one immutable frame."""
    returning = pair[-1] == "job" and bool(pair[-2])
    if _history_day(pair[2]) != (0 if returning else 1) or not original:
        return ""
    decoded = _transcript_rgb(frame)
    if not decoded:
        return ""
    raw, width, height = decoded
    bands = _transcript_bands(raw, width, height)
    job = pair[-1] == "job"
    if returning:
        # Older maps and contact cards above the previous answer do not
        # belong to this exchange. Never discard a later line.
        bands = bands[-5:]
        if len(bands) != 5 or not 6 <= bands[-3][0] <= 48:
            return ""
    if not 3 <= len(bands) <= 24 or (not job and len(bands) not in (4, 5)):
        return ""
    clocks = {-2: pair[2]} if job else {-len(bands): pair[1]}
    if len(pair) == 5:
        clocks[-2] = pair[2]
    if len(pair) == 6:
        # A narrow composer crop can leave just three pixels to the left.
        # Require two aligned incoming lines under a centered system tip.
        left = bands[-1][0]
        if (len(bands) != 4 or not 3 <= left <= 48 or bands[-2][0] < 3
                or abs(bands[-2][0] - left) > 4 or abs(bands[1][0] + bands[1][2] - width) > 60):
            log("dated_read_blocked", scope="send", check="contact_layout", lines=len(bands))
            return ""
    elif not 6 <= bands[-1][0] <= 48:
        return ""
    for idx in clocks:
        x, _, end, _ = bands[idx]
        if abs(x + end - width) > 60 or not (40 if returning else 70) <= end - x <= (68 if returning else 160):
            return ""
    # An explicit conflicting day or numeric minute in the first reading is
    # a veto. Do not translate lookalike characters into the expected digits.
    labels = ["".join(line.split()).replace("：", ":") for line in original.splitlines() if line.strip()]
    if len(labels) < 2:
        return ""
    last = _bubble_line(labels[-1])
    if last in ("你好", "您好") and last != _bubble_line(pair[4]):
        return ""
    if job and not returning and last != pair[4] and re.fullmatch(r"[\u4e00-\u9fff]+", last):
        return ""
    if len(pair) == 6:
        tip = re.fullmatch(r"你已添加了(.+?)[，,]?现在可以开始聊天了[。.:！!]?", labels[1])
        if tip and tip[1] != pair[5]:
            return ""
    for idx, stamp in clocks.items():
        # The last tiny bubble may be absent from the first reading.
        label = labels[0] if idx == -len(bands) else labels[-2]
        if idx == -2 and re.fullmatch(r"\D*\d{1,2}[:℃]?\d{1,2}", labels[-1]):
            label = labels[-1]
        expected = time.strftime("%H:%M", time.localtime(stamp)).lstrip("0")
        numeric = re.search(r"(?<!\d)(\d{1,2}):?(\d{2})$", label)
        if re.search(r"前天|今天|星期|周[一二三四五六日]|月.*日", label) or (returning and "昨天" in label):
            return ""
        if numeric and ":".join(numeric.groups()) != expected:
            return ""
    text = _dated_line_ocr(raw, width, height, bands, returning)
    lines = ["".join(line.split()).replace("：", ":") for line in text.splitlines() if line.strip()]
    if len(lines) != len(bands):
        log("dated_read_blocked", scope="send", check="line_count", lines=len(lines), expected=len(bands))
        return ""
    for idx, stamp in clocks.items():
        expected = time.strftime("%H:%M", time.localtime(stamp)).lstrip("0")
        if lines[idx] != ("" if returning else "昨天") + expected:
            log("dated_read_blocked", scope="send", check="clock")
            return ""
    return text


def _dated_line_ocr(raw, width, height, bands, returning):
    # A single color plane avoids subpixel fringes. Double the clock strokes
    # without interpolation and keep very short greetings at a smaller scale.
    from screenshot import encode_png
    stride = width * 3 + 1
    rows = []
    for left, top, right, bottom in bands:
        clock = abs(left + right - width) < 60 and right - left <= 160
        short = right - left < 80 and not clock
        padding = max(0, 10 - left)
        channel = 2 if short or (clock and not returning) else 1
        if clock:
            center = (left + right) // 2
            left, right = center - 80, center + 80
        else:
            left, right = max(0, left - 10), min(width, right + 10)
        if bottom - top > 34:
            return ""
        lines = []
        for y in range(max(0, top - 16), min(height, bottom + 17)):
            offset = y * stride + channel
            line = raw[offset + left * 3:offset + right * 3:3]
            if padding:
                line = b"\xff" * padding + line
            if short:
                line = bytes(line[i * 2 // 3] for i in range(len(line) * 3 // 2))
            else:
                doubled = bytearray(len(line) * 2)
                doubled[::2] = doubled[1::2] = line
                line = bytes(doubled)
            lines.append(line)
        rows.append([lines[i * 2 // 3] for i in range(len(lines) * 3 // 2)] if short
                    else [line for line in lines for _ in range(2)])
    w, h = max(len(lines[0]) for lines in rows) + 100, len(rows) * 116
    if w > 4000:
        return ""
    gray = bytearray(b"\xff" * (w * h))
    for index, lines in enumerate(rows):
        for y, line in enumerate(lines):
            pos = (index * 116 + 12 + y) * w + 32
            gray[pos:pos + len(line)] = line
    pixels = bytearray(len(gray) * 4)
    pixels[::4] = pixels[1::4] = pixels[2::4] = gray
    return _read_recipient_ocr((encode_png(w, h, bytes(pixels)),), "zh-Hans-CN")


def _contrast_transcript(frame):
    """Make the gray time and system lines legible without changing the capture."""
    decoded = _transcript_rgb(frame)
    if not decoded:
        return ""
    from screenshot import encode_png
    raw, width, height = decoded
    stride = width * 3 + 1
    gray = b"".join(raw[offset + 2:offset + stride:3] for offset in range(0, len(raw), stride))
    contrast = bytes(max(0, min(255, (level - 126) * 3)) for level in range(256))
    pixels = bytearray(width * height * 4)
    pixels[::4] = pixels[1::4] = pixels[2::4] = gray.translate(contrast)
    image = encode_png(width, height, bytes(pixels))
    return _read_recipient_ocr((image,), "zh-Hans-CN", enlarge_bubble=True)


def _same_greeting_glyph(frame):
    """Compare 你 in the standard first message and the two-character bubble on the same frame."""
    decoded = _transcript_rgb(frame)
    if not decoded:
        return False
    raw, width, height = decoded
    stride = width * 3 + 1
    # Only the first part of the two incoming lines reaches the left margin.
    # The gray center tips and clocks are lighter than the black message text.
    bands = []
    last = -10
    for y in range(height):
        start = y * stride + 2
        ink = [x for x, green in enumerate(raw[start:start + 240 * 3:3]) if green < 110]
        if not ink:
            continue
        if y - last > 4:
            bands.append([])
        bands[-1].extend((x, y) for x in ink)
        last = y
    if len(bands) != 2:
        return False
    first, last = bands
    x0 = min(x for x, _ in last)
    span = max(x for x, _ in last) - x0 + 1
    if not 40 <= span <= 68 or abs(min(x for x, _ in first) - x0) > 3:
        return False
    glyph = {(x - x0, y - last[0][1]) for x, y in last if x < x0 + span // 2 - 1}
    if len(glyph) < 45:
        return False
    # The seventh character of 我已经添加了你 must match, including blank pixels.
    first_ink = set(first)
    for pitch in range(22, 35, 2):
        for offset in range(-2, 3):
            left = x0 + pitch * 6 + offset
            for top in range(first[0][1] - 2, first[0][1] + 4):
                reference = {(x - left, y - top) for x, y in first_ink if left <= x < left + span // 2 - 1}
                if len(glyph & reference) >= .88 * len(glyph | reference):
                    return True
    return False


def _visible_opening_pair(pair, visible, frame=None, *, selected_row=None):
    if not pair or not visible:
        return False
    _, start, end, greeting, reply = pair[:5]

    def compact(value):
        return "".join(value.split()).replace("：", ":")

    def body(value):
        return re.sub(r"[，,。.！!？?]", "", compact(value))

    lines = _dated_chat_lines(visible, end)
    if len(pair) == 6:
        clock = time.strftime("%H:%M", time.localtime(start)).lstrip("0")
        tip = f"你已添加了{pair[5]}现在可以开始聊天了"
        if (frame and len(lines) == 4 and lines[0] in (clock, clock.replace(":", ""))
                and body(lines[2]) == body(greeting) and body(lines[1]) == tip and body(lines[3]) != body(reply)):
            # Require the original system tip and the exact reply on this frame.
            if _visible_opening_pair(pair, _contrast_transcript(frame)):
                return True
        if (len(lines) != 4 or lines[0] not in (clock, clock.replace(":", ""))
                or body(lines[1]) != tip or body(lines[2]) != body(greeting)
                or body(lines[3]) != body(reply)):
            log("opening_pair_unmatched", scope="send", check="same_minute",
                clock=bool(lines and lines[0] == clock), tip=len(lines) == 4 and body(lines[1]) == tip,
                greeting=len(lines) == 4 and body(lines[2]) == body(greeting),
                reply=len(lines) == 4 and body(lines[3]) == body(reply))
            return False
        return True
    if len(lines) not in (4, 5):
        return False
    # Only the optional, centered WeCom system tip may precede the greeting.
    if len(lines) == 5 and ("添加" not in lines[1] or "聊天" not in lines[1]):
        contrast = [compact(s) for s in _contrast_transcript(frame).splitlines() if s.strip()]
        if (len(contrast) != 5 or not re.fullmatch(r"你已添加了.{0,32}现在可以开始聊天了", body(contrast[1]))
                or body(contrast[2]) != body(greeting)):
            log("opening_pair_unmatched", scope="send", check="contact_tip")
            return False
    if body(lines[-3]) != body(greeting):
        log("opening_pair_unmatched", scope="send", check="bubbles",
            greeting_match=body(lines[-3]) == body(greeting), reply_match=body(lines[-1]) == body(reply))
        return False

    first, last = (time.strftime("%H:%M", time.localtime(t)).lstrip("0") for t in (start, end))
    reply_matches = body(lines[-1]) == body(reply)
    if reply_matches and lines[-2] == last and lines[0] in (first, first.replace(":", "")):
        return True
    # Never override a conflicting digit. A partial clock must be independently
    # read in full, in order, from the very same immutable transcript image.
    if not frame or (lines[-2] != last and lines[0] != first):
        log("opening_pair_unmatched", scope="send", check="clocks")
        return False
    value, expected = (lines[0], first) if lines[-2] == last else (lines[-2], last)
    digits = re.sub(r"[:.·]", "", value)
    if (len(digits) != len(expected) - 1 or sum(c.isdigit() for c in digits) < len(digits) - 1
            or any(c.isdigit() and c != d for c, d in zip(digits, expected.replace(":", "")))):
        log("opening_pair_unmatched", scope="send", check="clock_conflict", first_clock=value == lines[0])
        return False
    if not reply_matches:
        if len(body(lines[-1])) != len(body(reply)) or lines[-2] != last:
            return False
        enlarged = _read_recipient_ocr((frame,), "zh-Hans-CN", enlarge_bubble=True)
        second = _dated_chat_lines(enlarged, end)
        if (len(second) == len(lines) and second[0] in (first, first.replace(":", ""))
                and second[-2] == last and body(second[-3]) == body(greeting) and body(second[-1]) == body(reply)):
            log("opening_pair_short_bubble_verified", scope="send")
            return True
        # A tiny greeting can disappear or be misread at both scales. Restrict
        # the independent time proof to this greeting, with no competing clock.
        if body(reply) != "你好" or len(lines) != 5 or not selected_row or not selected_row():
            log("opening_pair_unmatched", scope="send", check="selected_row")
            return False
        if body(lines[-1]) == "您好":
            return False
        if not (body(lines[-1]).startswith("你") or body(lines[-1]).endswith("好")):
            left = _read_recipient_ocr((frame,), "zh-Hans-CN", left_bubbles=True)
            fragments = [body(line) for line in left.splitlines() if line.strip()]
            if (len(fragments) < 2 or fragments[-1] != body(reply) or len(fragments[-2]) < 4
                    or not body(greeting).startswith(fragments[-2])):
                if (not greeting.startswith("我已经添加了你") or len(fragments) != 2
                        or len(fragments[-1]) != 2 or not _same_greeting_glyph(frame)):
                    log("opening_pair_unmatched", scope="send", check="left_bubbles",
                        sizes=[len(item) for item in fragments[-3:]])
                    return False
        clocks = [line for line in second if re.fullmatch(r"\d{1,2}:\d{2}", line)]
        if clocks == [first, last]:
            return True
        if clocks and clocks not in ([first], [last]):
            return False
    numbers = _read_recipient_ocr((frame,), "en-US")
    clocks = [compact(line) for line in numbers.splitlines() if re.fullmatch(r"\d{1,2}:\d{2}", compact(line))]
    if clocks != [first, last]:
        log("opening_pair_unmatched", scope="send", check="clock_crosscheck", clocks=len(clocks))
        return False
    return True


def _preview_column(column, width, *, name):
    """Separate the colored WeChat and draft labels from low-contrast preview text."""
    floor = 148 if name else 135
    contrast = bytes(max(0, min(255, (level - floor) * 3)) for level in range(256))
    gray = bytearray(column[1::4].translate(contrast))
    marker_rows = {}
    labels = 0
    for i, (blue, green, red) in enumerate(zip(column[::4], column[1::4], column[2::4])):
        # Gray ClearType stems have red edges too. A real draft label has
        # saturated ink across a full word at the start of a preview.
        if red > 215 and red - max(blue, green) > 55:
            y, x = divmod(i, width)
            if x < 110:
                marker_rows.setdefault(y, set()).add(x)
        elif green - max(blue, red) < 24:
            continue
        labels += 1
        gray[i] = 255
    if labels < 24:
        return column, {}
    for y, ink in marker_rows.items():
        if len(ink) >= 8:
            start = y * width
            gray[start:start + max(ink) + 1] = b"\xff" * (max(ink) + 1)
    pixels = bytearray(len(column))
    pixels[::4] = pixels[1::4] = pixels[2::4] = gray
    return bytes(pixels), marker_rows


# Persist only digests from the confirmed send. A window handle is process-local.
_opening_screens: dict[str, tuple] = {}


def _remember_opening_screen(receipt, header):
    if not receipt or not header:
        return
    try:
        if _chat_header_frame() != header:
            return
        transcript = _chat_transcript(header[0])
        if not transcript or _chat_header_frame() != header:
            return
        if len(_opening_screens) >= 128:
            _opening_screens.pop(next(iter(_opening_screens)))
        proof = (header[1], sha256(transcript[1]).digest())
        _opening_screens[receipt] = proof
        rlog.remember_opening_proof(receipt, *proof)
    except (OSError, ValueError, AttributeError, TypeError, RuntimeError, sqlite3.Error):
        return


def _completed_opening_anchor(store, account, cid, mid, opening):
    """Prove a read opening from the exact inbound and both local outbound receipts."""
    peer = _recipient_other(account, cid)
    if (not peer or not mid or rlog._queue_account != account or not _opening_account_matches(store, account)
            or not isinstance(opening, dict) or not opening.get("version")):
        return None
    items = opening.get("items") or []
    if len(items) != 2 or items[0].get("kind") != "text" or items[1].get("kind") != "location":
        return None
    card = _location_value(items[1].get("location"))
    body = _normalize_outbound_text(str(items[0].get("content") or ""))
    if not card or len(body) < 20:
        return None
    try:
        with rlog._welcome_conn() as ledger:
            receipt = ledger.execute("""SELECT text_id,message_id FROM opening_cards
                WHERE conv_id=? AND version=? AND seq=? AND trigger_id=? AND state='sent'""",
                (cid, opening["version"], items[1]["seq"], str(mid))).fetchone()
        if not receipt:
            return None
        with closing(store._conn("message.db")) as db:
            rows = db.execute("""SELECT message_id,send_time,CAST(sender_id AS TEXT),content_type,content
                FROM message_table WHERE conversation_id=? AND content_type IS NOT 1011
                ORDER BY CASE WHEN send_time>32503680000 THEN send_time/1000.0 ELSE send_time END DESC,
                         message_id DESC LIMIT 3""", (cid,)).fetchall()
            if len(rows) != 3:
                return None
            location, text, inbound = rows
            if (str(inbound[0]) != str(mid) or inbound[2] != peer or location[2] != account or text[2] != account
                    or tuple(receipt) != (f"{cid}:{text[0]}", f"{cid}:{location[0]}")
                    or text[3] not in (0, 2, 573) or _opening_outbound_text(text[4]) != body
                    or location[3] not in (6, 48) or not _matching_historical_location(location[4], card)):
                return None
            start, end = _to_ts(inbound[1]), _to_ts(location[1])
            if (not start or not start <= _to_ts(text[1]) <= end or end - start > 300
                    or _history_day(start) is None or _history_day(end) is None or not 0 <= time.time() - end < 86400):
                return None
            screen = _opening_screens.get(receipt[1]) or rlog.opening_proof(account, receipt[1])
            if screen and _history_day(start) == 1:
                # A long opening can hide the timestamp. Yesterday's list rows
                # then have no minute to distinguish two chats ending in a map.
                midnight = int(datetime.fromtimestamp(start).replace(hour=0, minute=0, second=0).timestamp())
                if db.execute("""SELECT 1 FROM message_table m WHERE m.conversation_id<>?
                        AND m.content_type IN (6,48)
                        AND (m.send_time BETWEEN ? AND ? OR m.send_time BETWEEN ? AND ?)
                        AND NOT EXISTS (SELECT 1 FROM message_table newer
                            WHERE newer.conversation_id=m.conversation_id AND newer.content_type IS NOT 1011
                            AND newer.message_id>m.message_id) LIMIT 1""",
                        (cid, midnight, midnight + 86399, midnight * 1000, (midnight + 86400) * 1000 - 1)).fetchone():
                    return None
            # A long welcome pushes the original chat clock off screen. With a
            # fresh receipt fingerprint, compare list times against *current*
            # previews. A competing map in the same time window always vetoes.
            if screen:
                low, high = end - 60, end + 60
                if db.execute("""SELECT 1 FROM message_table m WHERE m.conversation_id<>?
                        AND (m.send_time BETWEEN ? AND ? OR m.send_time BETWEEN ? AND ?)
                        AND (m.content_type IN (6,48) OR NOT EXISTS (
                            SELECT 1 FROM message_table newer WHERE newer.conversation_id=m.conversation_id
                            AND newer.content_type IS NOT 1011
                            AND (CASE WHEN newer.send_time>=100000000000 THEN newer.send_time/1000
                                      ELSE newer.send_time END)>?)) LIMIT 1""",
                        (cid, low, high, low * 1000, high * 1000 + 999, high)).fetchone():
                    return None
            else:
                low, high = start - 90, end + 90
                if db.execute("""SELECT 1 FROM message_table WHERE conversation_id<>?
                        AND (send_time BETWEEN ? AND ? OR send_time BETWEEN ? AND ?) LIMIT 1""",
                        (cid, low, high, low * 1000, high * 1000 + 999)).fetchone():
                    return None
            return str(mid), start, end, body, card["name"], receipt[1], screen, "completed"
    except (AttributeError, OSError, KeyError, TypeError, ValueError, sqlite3.Error):
        return None


def _visible_completed_opening(pair, visible, header=None, frame=None):
    lines = _dated_chat_lines(visible, pair[1])
    if (not lines and pair[6] and _history_day(pair[1]) == 1
            and not re.search(r"昨天|前天|今天|星期|周[一二三四五六日]|\d{1,2}[:：]\d{2}", visible)):
        # Only exact saved title + transcript digests can prove a hidden clock.
        lines = visible.splitlines()
    if not lines:
        return False
    clock = time.strftime("%H:%M", time.localtime(pair[1])).lstrip("0")
    clocks = [i for i, line in enumerate(lines) if line.lstrip("0") == clock]
    if pair[6]:
        if not frame or not header or pair[6] != (header[1], sha256(frame).digest()):
            return False
        if not clocks and not any(re.fullmatch(r"\d{1,2}:\d{2}", line) for line in lines):
            clocks = [-1]
    if len(clocks) != 1:
        return False

    def compact(value):
        return re.sub(r"[^\u4e00-\u9fffA-Za-z0-9]", "", value)
    suffix = compact(pair[3])[-16:]
    name = compact(pair[4])
    transcript = compact("".join(lines[clocks[0] + 1:]))
    return (len(suffix) == 16 and len(name) >= 4 and transcript.count(suffix) == 1
            and name in transcript.partition(suffix)[2])


def _opening_pair_row(pair, hwnd, draft=""):
    """A list preview can locate a row. Only the original chat can prove identity."""
    from screenshot import encode_png, grab
    width, height, pixels = grab(hwnd, method="screen")
    divider = _chat_pane_left(pixels, width, height)
    if not divider or win.win32gui.GetForegroundWindow() != hwnd:
        return None
    completed = pair[-1] == "completed"
    if completed and _history_day(pair[2]) == 0:
        return _unread_time_row([(False, pair[2], pair[0])], pair[0], [], hwnd, divider)
    if completed and _history_day(pair[2]) != 1:
        return None
    timed_post = pair[-1] == "timed-posted"
    dated_post = pair[-1] == "dated-posted"
    posted = timed_post or dated_post or pair[-1] == "posted"
    if (timed_post and _history_day(pair[2]) != 0) or (dated_post and _history_day(pair[2]) != 1):
        return None
    if not posted and time.localtime(pair[2])[:3] == time.localtime(time.time())[:3]:
        point = _unread_time_row([(False, pair[2], pair[0])], pair[0], [], hwnd, divider)
        if point:
            return point
    # Yesterday's rows can all display the same date. A saved draft also
    # replaces both the original preview and the time when leaving a chat.
    # The preview begins just after the avatar, well before the middle of
    # the sidebar. Preserve the draft marker and leave out the date column.
    left, right = min(120, divider * 2 // 5) * 2, (divider - 36) * 2
    name = pair[5] if len(pair) == 6 else ""
    w, h = width * 2, height * 2
    if not 0 < left < right < w:
        return None
    if name and len(pixels) == width * height * 4:
        # Preserve the thin strokes of two-character greetings. StretchBlt's
        # halftone interpolation makes the two glyphs run together.
        rows = []
        for y in range(height):
            start = (y * width + left // 2) * 4
            row = pixels[start:start + (right - left) * 2]
            doubled = b"".join(row[i:i+4] * 2 for i in range(0, len(row), 4))
            rows.append(doubled * 2)
        column = b"".join(rows)
    else:
        w, h, enlarged = grab(hwnd, scale=2.0, method="screen")
        if (w, h) != (2 * width, 2 * height):
            return None
        column = b"".join(enlarged[(y * w + left) * 4:(y * w + right) * 4] for y in range(h))
    if win.win32gui.GetForegroundWindow() != hwnd:
        return None
    width = right - left
    cleaned, marker_rows = _preview_column(column, width, name=name)
    image = encode_png(width, h, cleaned)
    result = _read_recipient_ocr((image,), "zh-Hans-CN", words=True)
    if not result or win.win32gui.GetForegroundWindow() != hwnd:
        return None
    def preview_lines(raw, padding=0):
        lines = []
        fragments = sorted(json.loads(raw)["lines"], key=lambda line: (line["y"], line.get("x", 0)))
        for fragment in fragments:
            y = (int(fragment["y"]) - padding) // 2
            x = int(fragment.get("x", 0))
            value = "".join(fragment["text"].split())
            if lines and y - lines[-1][1] <= 4:
                value = lines[-1][0] + value
                _, y, x = lines.pop()
            lines.append((value, y, x))
        return lines

    lines = preview_lines(result)
    draft_text = "".join((draft or "").split())
    prefix = draft_text[:4]
    # Emoji codes can be rendered as an icon in the list. Check the four
    # literal characters immediately after the icon when the code is absent.
    emoji = re.match(r"^\[[^\]]{1,6}\](.{4})", draft_text)
    hits = []
    drafts = []
    for text, y, x in lines:
        if not 75 <= y < height - 10:
            continue
        if name and not any(label.removesuffix("@微信") == name and 12 <= y - row <= 35 for label, row, _ in lines):
            continue
        text = text.removesuffix("昨天")
        saved = re.match(r"^[\[【]?草稿[\]】]?(.*)", text)
        point = (divider * 2 // 5, y)
        if completed:
            # Yesterday's map preview is only a navigation hint. Require a
            # unique row, then the dated clock and exact opening in the chat.
            if re.fullmatch(r"[\[【]位置[\]】].*", text):
                hits.append(point)
            continue
        if posted:
            # A recent outgoing preview only locates a possible row. Never
            # open an unsent draft, or choose between identical previews.
            draft_marker = any(len(marker_rows.get(dy, ())) >= 8 for dy in range(y * 2 - 4, y * 2 + 30))
            if saved or draft_marker:
                continue
            if dated_post:
                # Yesterday has no list clock. A follow-up can start with the
                # same words but lack the opening's leading emoji marker.
                prefix = re.sub(r"^\[[^\]]{1,6}\]", "", pair[3])[:6]
                marker = re.match(r"^\[([^\]]{1,6})\]", pair[3])
                if marker and not text.startswith(("[" + marker[1][0], "【" + marker[1][0])):
                    continue
                if not 0 <= text.find(prefix) <= (8 if marker else 0):
                    continue
            if 0 <= text.find(pair[4][:3]) <= 5:
                hits.append(point)
            continue
        if saved and len(prefix) == 4 and saved[1].startswith(prefix):
            drafts.append(point)
        elif 52 <= x <= 112 and len(prefix) == 4 and (
                text.startswith(prefix) or (emoji and 0 <= text.find(emoji[1]) <= 4)):
            # The red label must span a word immediately before the draft.
            # A red dot, the avatar, or a nickname containing the prefix cannot qualify.
            red = set()
            for row in range(y * 2 - 4, min(h, y * 2 + 30)):
                red.update(dx for dx in marker_rows.get(row, ()) if dx < x)
            if len(red) >= 24 and max(red) - min(red) >= 40 and x - max(red) <= 18:
                drafts.append(point)
        elif not saved and _bubble_line(text) == _bubble_line(pair[4]):
            hits.append(point)
    # A known saved draft replaces the inbound preview. An unrelated "你好"
    # elsewhere in the list does not compete with a unique draft.
    if drafts or (len(pair) == 5 and prefix and marker_rows):
        hits = drafts
    if name and not hits:
        # Windows OCR sometimes splits a two-character greeting into radicals
        # depending on its vertical position. Re-read the identical pixels,
        # requiring both the original title and the exact greeting on one row.
        titles = [y for label, y, _ in lines if label.removesuffix("@微信") == name]
        if len(titles) != 1:
            return None
        title = titles[0]
        if any(len(marker_rows.get(y, ())) >= 8 for y in range(2 * title + 18, 2 * title + 90)):
            return None
        for padding in (2, 6, 4):
            padded = b"\xff" * (padding * width * 4) + cleaned
            image = encode_png(width, h + padding, padded)
            raw = _read_recipient_ocr((image,), "zh-Hans-CN", words=True)
            if win.win32gui.GetForegroundWindow() != hwnd:
                return None
            if not raw:
                continue
            reread = preview_lines(raw, padding)
            labels = [y for label, y, _ in reread if label.removesuffix("@微信") == name]
            if len(labels) > 1 or labels and abs(labels[0] - title) > 4:
                return None
            if labels:
                hits = [(divider * 2 // 5, y) for text, y, _ in reread
                        if 75 <= y < height - 10 and 12 <= y - title <= 35
                        and _bubble_line(text.removesuffix("昨天")) == _bubble_line(pair[4])]
                if hits:
                    break
    # Short follow-ups and full openings can share a preview. The outbox
    # minute selects a candidate only; the full chat still has to match.
    if posted and hits and (timed_post or len(hits) > 1) and _history_day(pair[2]) == 0:
        point = _unread_time_row([(False, pair[2], pair[0])], pair[0], [], hwnd, divider,
                                 frame=(w, h, enlarged), previews=hits, exact_clock=timed_post)
        hits = [point] if point else []
    if len(hits) != 1:
        log("history_preview_unmatched", scope="send", message_id=pair[0], hits=len(hits),
            lines=len(lines), drafts=len(drafts), marker_rows=len(marker_rows), divider=divider)
        return None
    return hits[0]


def _first_unread_direct(store, cid, unread, badges):
    """Use the latest private incoming timestamp only to navigate. Recheck cursors after opening."""
    if not badges or not 64 <= badges[0][1] <= 90:
        return None
    account = _recipient_account(store)
    if {key for key in unread if _recipient_other(account, key)} != {cid}:
        return None
    peer = _recipient_other(account, cid)
    database = store._conn("message.db")
    if database is None:
        return None
    with closing(database) as db:
        latest = db.execute("""SELECT conversation_id, CAST(sender_id AS TEXT), send_time, content_type, content
            FROM message_table WHERE content_type IS NOT 1011 ORDER BY send_time DESC, message_id DESC LIMIT 2""").fetchall()
    if not latest or latest[0][0] != cid or latest[0][1] != peer:
        return None
    _, _, stamp, kind, raw = latest[0]
    if not 0 <= time.time() - _to_ts(stamp) < 3600:
        return None
    if len(latest) > 1 and latest[1][0] != cid and _to_ts(stamp) == _to_ts(latest[1][2]):
        return None
    if _read_message_text(raw, kind).strip():
        return badges[0]
    return None


def _listed_unread_badge(store, cid, unread, rows, badges):
    """Rank visible sessions by local message time when a system cursor is unlisted."""
    listed = {key for _, _, key in rows}
    if (cid not in listed or len(rows) != len(badges) or len(listed) != len(rows)
            or any(not is_system_conv(key) for key in unread - listed)):
        return None
    peer = _recipient_other(_recipient_account(store), cid)
    if not peer:
        return None
    order = []
    for pinned, stamp, key in rows:
        if not stamp or key == cid:
            messages = store.messages(key, limit=4)
            last = next((m for m in reversed(messages) if m.get("type") != 1011), None)
            if not last or (key == cid and str(last.get("sender_id")) != peer):
                return None
            if key == cid and listed != unread:
                # A generic friend event alone cannot disambiguate a partial list.
                text = str(last.get("text") or "").strip()
                if not text or text.startswith(("我已经添加了你", "我已添加你为好友")):
                    return None
            stamp = _to_ts(last.get("time"))
        if not stamp or (key == cid and not 0 <= time.time() - stamp < 86400):
            return None
        order.append((pinned, stamp // 60, key))
    if len({row[:2] for row in order}) != len(order):
        return None
    order.sort(reverse=True)
    return badges[[key for _, _, key in order].index(cid)]


def _unread_row(store, cid: str, cursors: dict, hwnd: int) -> tuple[int, int] | None:
    """A visible list row is a navigation hint. Only the target cursor may authorize sending."""
    unread = {key for key, cursor in cursors.items() if cursor[2] > 0}
    if cid not in unread or not hwnd:
        return None
    try:
        rows = [(bool(row.get("sticked")), _to_ts(row["last_time"]), row["id"])
                for row in store.sessions(limit=-1, with_names=False) if row["id"] in unread]
        from screenshot import grab
        width, height, pixels = grab(hwnd, method="screen")
        divider = _chat_pane_left(pixels, width, height)
        if not divider or win.win32gui.GetForegroundWindow() != hwnd:
            return None
        badges = _unread_badges(width, height, pixels, divider)
        if (len(badges) == len(rows) and {row[2] for row in rows} == unread and all(row[1] for row in rows)
                and len({row[:2] for row in rows}) == len(rows)):
            rows.sort(reverse=True)
            x, y = badges[[row[2] for row in rows].index(cid)]
        else:
            badge = _listed_unread_badge(store, cid, unread, rows, badges)
            if badge:
                x, y = badge
                log("unread_message_order", scope="send", listed=len(rows), unread=len(unread))
                return x + (divider - x) // 3, y + 14
            # A live client can report zero for every session's last_message_time.
            # The latest message in this exact private chat still has a send time.
            recent = [row for row in store.messages(cid, limit=4) if row.get("type") != 1011][-1:]
            preview = ""
            if recent and str(recent[0].get("sender_id")) == _recipient_other(_recipient_account(store), cid):
                stamp = _to_ts(recent[0].get("time"))
                if 0 <= time.time() - stamp < 86400:
                    rows = [row for row in rows if row[2] != cid]
                    rows.append((False, stamp, cid))
                    preview = str(recent[0].get("text") or "")
            badge = _first_unread_direct(store, cid, unread, badges)
            if not badge:
                badge = _unread_time_row(rows, cid, badges, hwnd, divider)
            if not badge:
                badge = _unread_preview_row(preview, badges, hwnd, divider)
            # Notifications can inflate the unread total. The sole avatar is a
            # navigation hint only. _only_target_opened still checks all cursors.
            if (not badge and len(badges) == 1 and preview.startswith(("我已经添加了你", "我已添加你为好友"))
                    and {key for key in unread if not is_system_conv(key)} == {cid}):
                badge = badges[0]
            if not badge:
                stamp = next((value for _, value, key in rows if key == cid), 0)
                log("unread_row_ambiguous", scope="send", badges=len(badges), rows=len(rows), unread=len(unread),
                    missing_times=sum(not t for _, t, _ in rows),
                    missing_private=sum(bool(_recipient_other(_recipient_account(store), k))
                                        for k in unread - {key for _, _, key in rows}),
                    listed=bool(stamp), age_seconds=int(time.time() - stamp) if stamp else None,
                    same_minute=sum(value // 60 == stamp // 60 for _, value, _ in rows))
                return None
            x, y = badge
        return x + (divider - x) // 3, y + 14
    except (AttributeError, ImportError, OSError, KeyError, TypeError, ValueError, sqlite3.Error):
        return None


def _history_result(lines: list, term: str, width: int, height: int) -> tuple[int, int] | None:
    """Only accept an exact preview in the chat-history section of the search popup."""
    matches = []
    section_y = None
    for line in sorted(lines, key=lambda item: item["y"]):
        value = "".join(line["text"].split())
        x, y, size = int(line["x"]), int(line["y"]), int(line["height"])
        if value == "聊天记录":
            section_y = y
        elif "全局搜索" in value:
            section_y = None
        elif (section_y is not None and value == term and 0 < size <= 60
              and section_y + size < y < height - size and size < x < width - size):
            matches.append((x + size // 2, y + size // 2))
    return matches[0] if len(matches) == 1 else None


def _history_highlight(lines: list, pixels: bytes, width: int, term: str) -> tuple[int, int] | None:
    """Locate a single faint blue preview. Only the opened conversation can prove identity."""
    labels = [("".join(line["text"].split()), int(line["x"]), int(line["y"])) for line in lines]
    headings = [(x, y) for label, x, y in labels if label == "聊天记录"]
    footers = [(x, y) for label, x, y in labels if "全局搜索" in label]
    if len(footers) != 1:
        return None
    column, end = footers[0]
    if end * width * 4 > len(pixels):
        return None
    if headings:
        left, top = headings[0]
        if len(headings) != 1 or not any(label == term and y < top and x > left for label, x, y in labels):
            return None
        if not 145 <= end - top <= 325 or not 0 < left < width - 140:
            return None
        x1, x2 = left + 85, left + 550
        y1, y2 = top + 60, end - 25
    else:
        # On light themes OCR can lose both the heading and the search field. The
        # two-line global search row shares its left margin with the preview above.
        if not (330 <= end <= 420 and 228 <= column <= min(width - 110, 440)):
            return None
        if not any(abs(x - column) <= 12 and 32 <= y - end <= 62 for _, x, y in labels):
            return None
        x1, x2 = column - 12, column + min(440, len(term) * 34 + 12)
        y1, y2 = end - 146, end - 80
    points = []
    for y in range(y1, y2):
        for x in range(x1, min(width - 15, x2)):
            offset = (y * width + x) * 4
            blue, green, red = pixels[offset:offset + 3]
            if blue > 170 and blue - green > 18 and green - red > 8:
                points.append((x, y))
    if len(points) < 25 or not 8 <= points[-1][1] - points[0][1] <= 40:
        return None
    xs = [point[0] for point in points]
    if not 32 <= max(xs) - min(xs) <= len(term) * 34:
        return None
    return (min(xs) + max(xs)) // 2, (points[0][1] + points[-1][1]) // 2


def _single_history_avatar(lines: list, pixels: bytes, width: int) -> tuple[int, int] | None:
    """A single row between the history and global search labels, even with faint text."""
    labels = [("".join(line["text"].split()), int(line["x"]), int(line["y"])) for line in lines]
    headings = [(x, y) for label, x, y in labels if "聊天记录" in label]
    footers = [(x, y) for label, x, y in labels if "全局搜索" in label]
    if len(footers) != 1 or len(headings) > 1:
        return None
    column, end = footers[0]
    if headings:
        left, top = headings[0]
    elif (330 <= end <= 420 and 228 <= column <= 440
          and any(abs(x - column) <= 12 and 32 <= y - end <= 62 for _, x, y in labels)
          and any(abs(x - column) <= 40 and 95 <= end - y <= 190 for _, x, y in labels)):
        left, top = column - 100, end - 240
    else:
        return None
    if not 185 <= end - top <= 310 or not 110 < left < width - 210 or end * width * 4 > len(pixels):
        return None
    # Find a single avatar in this section. Navigate via the adjacent text, not the photo.
    rows = []
    for y in range(top + 46, end - 34):
        start = (y * width + left) * 4
        strip = pixels[start:start + 72 * 4]
        if sum(min(strip[i:i + 3]) < 221 for i in range(0, len(strip), 4)) >= 24:
            rows.append(y)
    if not 36 <= len(rows) or rows[-1] - rows[0] > 100:
        return None
    return left + 36, (rows[0] + rows[-1]) // 2


def _history_row(hwnd: int, term: str, *, recheck=True) -> tuple[int, int] | None:
    from screenshot import encode_png, grab

    try:
        width, height, pixels = grab(hwnd, scale=2.0, method="screen")
        # Keep unrelated chat text out of the recognizer. On the factory desktop it
        # merged the chat title with the search box, losing the history section.
        right, bottom = min(width, 610), min(height, 530)
        crop = b"".join(pixels[y * width * 4:(y * width + right) * 4] for y in range(bottom))
        image = encode_png(right, bottom, crop)
        preview = _read_recipient_ocr((image,), "zh-Hans-CN", words=True)
        if not preview and win.win32gui.GetForegroundWindow() == hwnd:
            preview = _read_recipient_ocr((image,), "zh-Hans-CN", words=True)
        if not preview:
            log("history_preview_empty", scope="send")
            return None
        result = json.loads(preview)
        point = _history_result(result["lines"], term, right, bottom)
        if not point:
            point = _history_highlight(result["lines"], crop, right, term)
        if not point:
            avatar = _single_history_avatar(result["lines"], crop, right)
            if avatar:
                point = (avatar[0] + 94, avatar[1])
        if not point:
            log("history_preview_unresolved", scope="send", width=width, height=height,
                fields=[(int(line["x"]), int(line["y"]), len(line["text"].strip()),
                         "".join(line["text"].split()) in ("聊天记录", term),
                         "全局搜索" in "".join(line["text"].split())) for line in result["lines"][:16]])
            return None
        x, y = point
        if not 220 < x < 800 or y < 155:
            return None
        # OCR can take a moment. The matching line must still be in the same place.
        w, h, fresh = grab(hwnd, scale=2.0, method="screen")
        if (width, height) != (w, h) or win.win32gui.GetForegroundWindow() != hwnd:
            return None
        for row in range(y - 12, y + 12):
            start = (row * width + x - 16) * 4
            if pixels[start:start + 160] != fresh[start:start + 160]:
                # The result list changed during OCR. Start a fresh, independent
                # read before any navigation and require a stable second image.
                log("history_preview_changed", scope="send", recheck=recheck)
                if recheck:
                    return _history_row(hwnd, term, recheck=False)
                return None
        return x // 2, y // 2
    except (AttributeError, OSError, KeyError, TypeError, ValueError, IndexError) as exc:
        log("history_preview_failed", scope="send", error_type=type(exc).__name__)
        return None


def _opening_gap_blocked(store, message_id, check):
    """Record only transitions, without the contact, message body or search term."""
    checks = vars(store).setdefault("_opening_gap_checks", {})
    if checks.get(message_id) != check:
        checks[message_id] = check
        log("opening_gap_blocked", scope="send", message_id=message_id, check=check)


def _posted_opening(store, account, cid, text_id, expected):
    """Bind to the latest exact opening. Shared text also needs a unique, visible clock."""
    if not text_id.startswith(cid + ":") or not _recipient_other(account, cid) or _recipient_account(store) != account:
        return None
    mid = text_id.rsplit(":", 1)[-1]
    body = _normalize_outbound_text(expected)
    prefix = re.sub(r"^\[[^\]]{1,6}\]", "", body)[:4]
    if len(body) < 80 or not re.fullmatch(r"[\u4e00-\u9fff]{4}", prefix):
        _opening_gap_blocked(store, mid, "opening_format")
        return None
    try:
        with closing(store._conn("message.db")) as db:
            last = db.execute("""SELECT message_id,send_time,CAST(sender_id AS TEXT),content_type,content
                FROM message_table WHERE conversation_id=? ORDER BY send_time DESC,message_id DESC LIMIT 1""",
                              (cid,)).fetchone()
            if (not last or text_id != f"{cid}:{last[0]}" or last[2] != account or last[3] not in (0, 2, 573)
                    or _opening_outbound_text(last[4]) != body):
                _opening_gap_blocked(store, mid, "outbound_changed")
                return None
            stamp = _to_ts(last[1])
            if not 0 <= time.time() - stamp <= VERIFIED_OPENING_CARD_MAX_AGE:
                _opening_gap_blocked(store, mid, "outbound_age")
                return None
            # Yesterday's sidebar has no HH:MM. Require an explicit dated
            # timestamp immediately above the opening in the original chat.
            day = _history_day(stamp)
            if day is None:
                return None
            kind = "dated-posted" if day == 1 else "posted"
            pair = str(last[0]), stamp, stamp, body, prefix, text_id, kind
            rivals = db.execute("""SELECT send_time,content FROM message_table m WHERE conversation_id<>?
                AND content_type IN (0,2,573) AND (instr(CAST(content AS BLOB),?)>0 OR instr(CAST(content AS BLOB),?)>0)
                AND (send_time>=? OR NOT EXISTS (
                    SELECT 1 FROM message_table n WHERE n.conversation_id=m.conversation_id
                    AND (n.send_time,n.message_id)>(m.send_time,m.message_id)))""",
                (cid, prefix[:3].encode(), body[-6:].encode(), stamp - RECOVERY_REPLY_MAX_AGE))
            for raw_stamp, raw in rivals:
                text = _opening_outbound_text(raw) or _pb_text(raw)
                if not text:
                    _opening_gap_blocked(store, mid, "unreadable_competitor")
                    return None
                if not _visible_posted_opening(pair, text):
                    continue
                rival_stamp = _to_ts(raw_stamp)
                if (not rival_stamp or rival_stamp > time.time() or rival_stamp // 60 == stamp // 60
                        or time.time() - stamp < 3600):
                    _opening_gap_blocked(store, mid, "competing_text")
                    return None
                if day == 0:
                    pair = (*pair[:-1], "timed-posted")
            return pair
    except (AttributeError, OSError, TypeError, ValueError, sqlite3.Error):
        _opening_gap_blocked(store, mid, "outbound_query")
        return None


def _visible_posted_opening(pair, visible, *, missing=0):
    """The chat must end with a substantial, ordered suffix of the confirmed outbound."""
    from difflib import SequenceMatcher

    def compact(value):
        return re.sub(r"[^\u4e00-\u9fff0-9]", "", value)[-110:]

    expected, current = compact(pair[3]), compact(visible)
    if missing:
        expected = expected[:-missing]
    # A partial read can request another pass, never authorize a card.
    required = 8 - missing
    if len(expected) < 65 or not current.endswith(expected[-required:]):
        return False
    return SequenceMatcher(None, expected, current, autojunk=False).ratio() >= .8


def _reread_posted_suffix(pair, decoded):
    """Recover a dropped final line from the same blue outgoing bubble."""
    from screenshot import encode_png
    raw, width, height = decoded
    stride = width * 3 + 1
    # The blue channel gives the most contrast on the outgoing background.
    # Retain some green for the thin ClearType strokes of adjacent glyphs.
    gray = bytes((7 * blue + 3 * green) // 10 for y in range(0, len(raw), stride)
                 for green, blue in zip(raw[y+2:y+stride:3], raw[y+3:y+stride:3]))
    pixels = bytearray(len(gray) * 4)
    pixels[::4] = pixels[1::4] = pixels[2::4] = gray
    for padding in (0, 6):
        image = encode_png(width, height + padding, b"\xff" * (padding * width * 4) + pixels)
        reread = _read_recipient_ocr((image,), "zh-Hans-CN")
        if _visible_posted_opening(pair, reread):
            return True
    return False


def _verify_posted_transcript(pair, visible, frame):
    complete = _visible_posted_opening(pair, visible)
    dated = pair[-1] == "dated-posted"
    if complete and not dated:
        return True
    # Only a truncated suffix qualifies for a reread. A following message
    # or a different ending must not be discarded by the alternate reader.
    if not complete and not any(_visible_posted_opening(pair, visible, missing=n) for n in range(1, 5)):
        return False
    decoded = _transcript_rgb(frame)
    if not decoded:
        return False
    if dated:
        if _history_day(pair[2]) != 1:
            return False
        clock = time.strftime("%H:%M", time.localtime(pair[2])).lstrip("0")
        labels = ["".join(s.split()).replace("：", ":") for s in visible.splitlines()]
        if any(re.fullmatch(r"(?:昨天)?\d{1,2}:?\d{2}", s)
               and s.removeprefix("昨天").replace(":", "") != clock.replace(":", "") for s in labels):
            return False
        raw, width, height = decoded
        bands = _transcript_bands(raw, width, height)
        # Require one centered clock, directly followed by the aligned,
        # right-side body. A typed time or a new incoming bubble is a veto.
        clocks = [i for i, (x, _, end, _) in enumerate(bands)
                  if abs(x + end - width) <= 60 and 70 <= end - x <= 160]
        if len(clocks) != 1:
            return False
        lines = bands[clocks[0]:]
        if (len(lines) < 4 or lines[1][0] < 60 or not 20 <= lines[1][1] - lines[0][3] <= 90
                or any(abs(line[0] - lines[1][0]) > 24 for line in lines[2:])):
            return False
        header = _dated_line_ocr(raw, width, height, lines[:2], False)
        parts = ["".join(s.split()).replace("：", ":") for s in header.splitlines() if s.strip()]
        if len(parts) != 2 or parts[0] != "昨天" + clock or not 0 <= parts[1].find(pair[4]) <= 8:
            return False
    return complete or _reread_posted_suffix(pair, decoded)


def _send_text(store: Store, name: str, cid: str, body: str, *, route: str,
               log_fn, readback_before: dict[str, str] | None = None,
               require_recipient: bool = False, authorize=None, authorize_before_paste=None, open_only: bool = False,
               capture_recipient: bool = False, prepare_draft: bool = False, evidence=None, dispatch_guard=None,
               retry_missing_heading: bool = False, recovery_term: str = "", recovery_dispatch: bool = False,
               posted_opening=None, prefer_opening: bool = False, unread_only: bool = False,
               confirmed_reply=None, verified_followup: bool = False, recovery_anchor=None,
               **context: object) -> tuple[str, str, str]:
    """Run the existing sender and classify its send or navigation evidence."""
    global _recipient_proof, _recipient_cursor_frame
    _recipient_cursor_frame = None
    if evidence is not None:
        evidence.clear()
    core_step = -1
    _recipient_proof = None
    # The first text answering a real inbound needs positive evidence of the
    # opened chat, even when the contact index has only one matching nickname.
    inbound_opening = (route == "opening" and context.get("part", 1) == 1
                       and str(context.get("message_id", "")).isdigit())
    require_recipient = require_recipient or open_only or recovery_dispatch or inbound_opening
    account = _recipient_account(store)
    peer = _recipient_other(account, cid)
    guard = _recipient_guard_enabled(cid) or require_recipient
    special_name = cid.startswith("S:") and _needs_exact_recipient_heading(
        store, peer, name if name != cid else "")
    if (special_name or require_recipient) and not peer:
        return "blocked", _RECIPIENT_BLOCKED, ""
    private_notice = route == "appointment_notice"
    if private_notice and authorize is None:
        return "blocked", _RECIPIENT_BLOCKED, ""
    use_binding_cache = _recipient_binding_enabled and not private_notice
    use_native_search = bool(peer and (guard or special_name or not _recipient_ocr_enabled))
    search_guard = guard or (special_name and not _recipient_ocr_enabled)
    strict_search = (_recipient_binding_enabled or open_only or special_name or private_notice
                     or recovery_dispatch or route == "manual_attachment")
    managed = use_binding_cache and remote_cfg.recipient_binding_account_active(account)
    binding = remote_cfg.recipient_bindings(account).get(cid) if managed else None
    search_name = ""
    completed_pair = None
    completed_config = None

    def completed_anchor():
        nonlocal completed_config
        if (route not in ("auto", "recontact") or not context.get("message_id")
                or managed or binding or not _brain or (route == "recontact" and not recovery_dispatch)):
            return None
        if completed_config is None:
            completed_config = _brain.opening()
        return _completed_opening_anchor(store, account, cid, context["message_id"], completed_config)

    if unread_only and (not inbound_opening or use_binding_cache):
        return "blocked", _RECIPIENT_BLOCKED, ""
    if use_binding_cache and guard and not managed:
        return "blocked", _RECIPIENT_BLOCKED, ""
    if unread_only:
        name = search_name = _UNNAMED_CHAT
    elif guard and binding:
        name, report = _resolve_recipient(store, cid, binding)
        if report and report != binding["status"]:
            _queue_recipient_report(account, cid, report, binding["remark"])
        if not name or binding["status"] != "verified":
            return "blocked", _RECIPIENT_BLOCKED, ""
    elif private_notice:
        # Appointment commands have their own exact remark and lease checks.
        name = _local_recipient_term(store, cid) or _conversation_peer_name(store, cid)
        if not name:
            return "blocked", _RECIPIENT_BLOCKED, ""
    elif use_native_search or guard:
        name, search_name, conflict = _recipient_search_choice(
            store, cid, allow_session=not managed, allow_cursor_hint=True)
        if (not name or prefer_opening) and not conflict:
            completed_pair = completed_anchor()
            if completed_pair:
                name = search_name = _UNNAMED_CHAT
        if not name:
            if conflict and managed:
                _queue_recipient_report(account, cid, "conflict")
            if evidence is not None:
                evidence["unsent"] = True
            log("wecom_send", level="warning", scope="send", route=route, phase="result",
                reason_code="recipient_name_conflict" if conflict else "recipient_search_unaddressable",
                outcome="blocked", sender_pid=os.getpid(), **context)
            return "blocked", _RECIPIENT_BLOCKED if conflict else _RECIPIENT_ALIAS_MISSING, ""
    if not search_name:
        search_name = (_recipient_search_term(store, peer, name, preserve=bool(binding))
                       if use_native_search else name)
    if not search_name:
        if evidence is not None:
            evidence["unsent"] = True
        log("wecom_send", scope="send", route=route, phase="result", outcome="blocked",
            reason_code="recipient_alias_unverified", **context)
        return "blocked", _RECIPIENT_BLOCKED, ""
    if recovery_term and name != recovery_term:
        return "blocked", _RECIPIENT_BLOCKED, ""
    original_search = search_name
    recovery_mid = (context.get("message_id") if recovery_dispatch and route in ("auto", "recontact")
                    and use_native_search and not managed and not binding else None)
    timed_recovery = _timed_job_question(store, account, cid, recovery_mid) if recovery_mid else None
    cursor_guard = use_native_search and (
        inbound_opening or timed_recovery is not None or posted_opening is not None or
        name == _UNNAMED_CHAT or _search_needs_cursor(store, account, peer, search_name)
        or (search_name not in name and _search_needs_cursor(store, account, peer, name))
    )
    inbound_anchor = None
    transcript = None
    if use_native_search and not binding and not private_notice and not managed and not unread_only and (
            cursor_guard or recovery_mid):
        inbound_anchor = None if completed_pair else _inbound_search_anchor(store, account, cid)
        # A searchable alias can still have a changing title. Prefer the
        # account-unique question only for this exact recovery turn.
        if not cursor_guard and inbound_anchor and (
                inbound_anchor[0] != str(recovery_mid) or not _JOB_QUESTION.search(inbound_anchor[1])):
            inbound_anchor = None
        if inbound_anchor:
            cursor_guard = True
            search_name = inbound_anchor[1]
        elif name == _UNNAMED_CHAT and search_name != _UNNAMED_CHAT:
            return "blocked", _RECIPIENT_ALIAS_MISSING, ""
    exchange = None
    if recovery_anchor is not None:
        if route != "manual_attachment" or not use_native_search or managed or binding:
            return "blocked", _RECIPIENT_BLOCKED, ""
        exchange = _attachment_recovery_anchor(store, account, cid, recovery_anchor)
        if not exchange:
            return "blocked", _RECIPIENT_BLOCKED, ""
        cursor_guard = True
        inbound_anchor = exchange[:2]
        search_name = exchange[1]
    search_guard = search_guard or cursor_guard
    strict_search = strict_search or cursor_guard
    cursors_before = {}
    heading = None
    header_frame = None
    search_before = None
    search_enter_frame = None
    search_pid = None
    search_from_main = False
    search_paste_authorized = False
    unread_row = None
    picker_seen_during_search = False
    opening_picker_before_search_paste = False
    phase = "start"
    send_enter_verified = False
    send_enter_dispatched = False
    started = monotonic()
    sent_after = time.time()
    message_watermark = None
    dispatch_after = None
    attempt_id = uuid4().hex
    # A queued text attachment may contain the same multi-fragment recruitment
    # message as an opening. Reconcile the full body before releasing its card.
    full_readback = route in ("opening", "manual_attachment")
    if route != "manual" and not open_only:
        if private_notice or full_readback:
            readback_before = _outbound_snapshot(store, cid, include_type_zero=True)
        else:
            readback_before = _outbound_snapshot(store, cid)

    def event(phase: str, *, foreground: dict | None = None, **fields: object) -> None:
        log("wecom_send", scope="send", route=route, phase=phase, attempt_id=attempt_id,
            sender_pid=os.getpid(), **context, **(_foreground_sample() if foreground is None else foreground), **fields)

    def hold_confirmed_misroute(observed: str = "") -> bool:
        if core_step < 4 or not peer or message_watermark is None or dispatch_after is None:
            return False
        # The core reports the first match. Require a single fresh matching
        # row across all conversations before disabling this search route.
        wrong_cid = _unique_misroute_outbound(store, account, message_watermark, dispatch_after, body)
        wrong_peer = _recipient_other(account, wrong_cid)
        if ((observed and wrong_cid != observed) or wrong_peer == peer
                or not (wrong_peer or (wrong_cid.startswith("R:") and len(wrong_cid) > 2))):
            return False
        key = (account, peer, _picker_search_digest(search_name))
        try:
            rlog.hold_misrouted_search(*key)
        except (OSError, sqlite3.Error):
            _pending_misroute_holds.add(key)
            event("misroute_hold_write_failed", level="error")
        else:
            event("misroute_search_held", level="warning", reason_code="wrong_conversation")
        return True

    def reject_picker(foreground: dict, stage: str) -> None:
        nonlocal picker_seen_during_search, opening_picker_before_search_paste
        same_search_process = (search_from_main and search_pid
                               and foreground.get("foreground_pid") == search_pid)
        picker_seen_during_search = bool(search_paste_authorized and same_search_process)
        opening_picker_before_search_paste = bool(
            route == "opening" and peer and same_search_process and core_step == 0
            and stage == "recipient_picker_before_search_paste" and not search_paste_authorized)
        raise _RecipientUnverified(stage)

    opening_pair = None
    intake = None
    draft_hint = ""

    def same_anchor():
        if exchange:
            return _attachment_recovery_anchor(store, account, cid, recovery_anchor) == exchange
        if intake:
            return (_fresh_cursors(store, account) == cursors_before
                    and _intake_exchange(store, account, cid, intake[0], confirmed_reply=confirmed_reply) == intake
                    and not _search_needs_cursor(store, account, peer, name))
        if completed_pair:
            return completed_anchor() == completed_pair
        if posted_opening:
            return _posted_opening(store, account, cid, posted_opening[5], posted_opening[3]) == posted_opening
        if opening_pair and opening_pair[-1] == "job":
            return _timed_job_question(store, account, cid, opening_pair[0]) == opening_pair
        if opening_pair:
            return _opening_clock_pair(store, account, cid) == opening_pair
        return _inbound_search_anchor(store, account, cid) == inbound_anchor

    def recipient_still_current() -> bool:
        nonlocal transcript
        # 2026-12-08：标题「认字」整条路线已废弃（见
        # docs/收件人核验-OCR路线废弃-20261208.md），但「标题帧有没有变」保留：
        # 它不是 OCR，是同一窗口的像素比对，误判率极低，且能挡住粘贴前会话被切走。
        # 关键是 `heading` 为 None（截不到标题）时必须放行——原来写成
        # `heading and ...`，截不到标题会让这里恒为 False，等于把拦截从
        # heading_capture 挪到「回车前授权」，客户照样发不出去。
        if search_pid:
            foreground = _foreground_sample()
            if (foreground.get("foreground_pid") != search_pid
                    or foreground.get("window_class", "").casefold() != "weworkwindow"):
                return False
        if not account or _recipient_account(store) != account:
            return False
        if use_binding_cache and (not remote_cfg.recipient_binding_account_active(account)
                                  or remote_cfg.recipient_bindings(account).get(cid) != binding):
            return False
        if use_binding_cache and not binding and use_native_search:
            current_name, current_search, _ = _recipient_search_choice(
                store, cid, allow_session=False, allow_cursor_hint=cursor_guard)
            if current_name != name or current_search != original_search:
                return False
        if use_native_search and not use_binding_cache and original_search != _UNNAMED_CHAT:
            current_name, current_search, _ = _recipient_search_choice(store, cid, allow_cursor_hint=cursor_guard)
            if current_name != name or current_search != original_search:
                return False
        if cursor_guard or verified_followup:
            if not header_frame or not _opening_account_matches(store, account):
                return False
            if _chat_header_frame() != header_frame:
                event("recipient_header_changed", stage=phase)
                return False
        if transcript is not None:
            current = _chat_transcript(header_frame[0], transcript[0])
            if not current or not same_anchor():
                event("history_verification_blocked", check="region_or_anchor_changed")
                return False
            if current != transcript:
                if phase not in ("chat", "send") or not (inbound_anchor or opening_pair or intake):
                    return False
                # Never recognize text in an old rectangle after a layout change.
                # Locate the composer again and prove the new chat from scratch.
                current = _chat_transcript(header_frame[0])
                if not current:
                    return False
                visible = _read_recipient_ocr((current[1],), "zh-Hans-CN")
                if (not verified_bubble(visible, current[1])
                        or not same_anchor()
                        or _chat_transcript(header_frame[0]) != current
                        or _chat_header_frame() != header_frame or not _opening_account_matches(store, account)):
                    event("inbound_recheck_failed")
                    return False
                transcript = current
                event("original_inbound_reverified", stage=phase)
            elif _chat_header_frame() != header_frame or not _opening_account_matches(store, account):
                return False
        return not heading or _recipient_heading() == heading

    def verified_bubble(visible, frame):
        if exchange:
            return _visible_recovery_exchange(exchange, visible)
        if intake:
            return _visible_intake(intake, visible, frame)
        if completed_pair:
            return (_active_preview_row(header_frame[0], unread_row)
                    and _visible_completed_opening(completed_pair, visible, header_frame, frame))
        if posted_opening:
            if not _active_preview_row(header_frame[0], unread_row):
                event("history_verification_blocked", check="posted_row")
                return False
            if not _verify_posted_transcript(posted_opening, visible, frame):
                event("history_verification_blocked", check="posted_transcript")
                return False
            return True
        if opening_pair:
            job = opening_pair[-1] == "job"

            def matches(text, **options):
                if job:
                    return _visible_timed_question(store, cid, opening_pair, text, **options)
                return _visible_opening_pair(opening_pair, text, **options)

            if _history_day(opening_pair[2]) == 1:
                if matches(visible):
                    return True
            elif not (job and opening_pair[-2]):
                return matches(visible, frame=frame, selected_row=lambda:
                               _selected_opening_row(store, cid, opening_pair, header_frame[0], unread_row))
            # The second reading must independently prove all lines, including
            # the date. Never combine a clock and bubble from different reads.
            reread = _dated_transcript(frame, opening_pair, visible)
            if not reread:
                event("history_verification_blocked", check="dated_transcript")
                return False
            return matches(reread)
        if _visible_inbound_matches(store, cid, inbound_anchor, visible):
            return True
        if (route in ("auto", "recontact") and inbound_anchor and str(context.get("message_id")) == inbound_anchor[0]
                and len(inbound_anchor[1]) >= 6):
            enlarged = _read_recipient_ocr((frame,), "zh-Hans-CN", enlarge_bubble=True)
            if enlarged and _visible_inbound_matches(store, cid, inbound_anchor, enlarged):
                return True
            if _same_job_clauses(store, cid, inbound_anchor, visible) or (
                    enlarged and _same_job_clauses(store, cid, inbound_anchor, enlarged)):
                return True
            # The map label may be merged into the last message. Require the
            # entire original multi-clause question on this very same frame.
            isolated = _last_incoming_line(frame)
            line = _bubble_line("".join(isolated.split()))
            if (line and _job_question_clause(line) == inbound_anchor[1]
                    and _visible_inbound_matches(store, cid, inbound_anchor, isolated)):
                event("original_inbound_reverified", stage="isolated_question")
                return True
        return (route == "auto" and capture_recipient and
                _registration_visible(store, account, cid, context.get("message_id"), visible))

    def list_navigation() -> bool:
        return phase == "search" and unread_row is not None

    def select_row() -> bool:
        if phase != "search" or not (unread_row or inbound_anchor):
            return False
        hwnd = search_enter_frame[0]
        if unread_row:
            point = (_opening_pair_row(opening_pair, hwnd, draft_hint) if opening_pair
                     else _unread_row(store, cid, cursors_before, hwnd))
            if point != unread_row:
                raise _RecipientUnverified("ambiguous_search_target")
        else:
            point = _history_row(hwnd, search_name)
            if not point or not (same_anchor() if exchange else _inbound_search_anchor(store, account, cid) == inbound_anchor):
                raise _RecipientUnverified("history_row_unverified")
        if dispatch_guard is not None and not dispatch_guard():
            raise _RecipientUnverified("round_unverified_before_row")
        if not _opening_account_matches(store, account):
            raise _RecipientUnverified("account_changed_before_row")
        if win.win32gui.GetForegroundWindow() != hwnd:
            raise _RecipientUnverified("foreground_changed_after_search")
        left, top, right, bottom = win.win32gui.GetWindowRect(hwnd)
        x, y = point
        if not (0 < x < right - left and 0 < y < bottom - top):
            raise _RecipientUnverified("ambiguous_search_target")
        win.click(left + x, top + y)
        event("recipient_row_selected", source="clock_pair" if opening_pair else "unread" if unread_row else "history")
        return True

    def authorize_enter() -> bool:
        nonlocal send_enter_verified, search_enter_frame, dispatch_after
        foreground = _foreground_sample()
        if _is_recipient_picker(foreground):
            if phase == "search":
                event("search_before_enter", foreground=foreground)
                reject_picker(foreground, "recipient_picker_before_search_enter")
            raise _RecipientUnverified("recipient_picker_before_send_enter")
        if phase == "send":
            if not search_guard:
                dispatch_after = time.time()
                return True
            if recovery_dispatch and route != "recontact" and dispatch_guard is not None and not dispatch_guard():
                raise _ReplyRoundChanged()
            permitted = authorize is None or authorize()
            if not permitted and route == "recontact" and evidence is not None:
                # The existing hook vetoes Enter before dispatch. This is proof
                # of no send, unlike a missing database receipt after Enter.
                evidence["unsent"] = True
            send_enter_verified = permitted and recipient_still_current()
            if send_enter_verified:
                dispatch_after = time.time()
            return send_enter_verified
        if phase == "search":
            event("search_before_enter", foreground=foreground)
            if not search_guard or not strict_search:
                return True
        if not search_guard:
            return True
        if phase != "search" or not search_before:
            return False
        if list_navigation():
            search_enter_frame = search_before
            return not open_only or authorize is None or authorize()
        search = _recipient_search_field()
        if not search or (search == search_before and not (inbound_anchor or intake)) or search[0] != search_before[0]:
            return False
        # 这里只确认「搜索框里确实出现了新内容」，不再读它的文字。
        # 搜索词是 send 用 Ctrl+V 粘贴进去的、我们自己的 name，库里也有权威值，
        # 没必要再用 OCR 把像素猜回文字（客户名可能是 `，`、`1`、`🐒`、`ㅤ`，
        # 猜不对反而把正确流程拦死）。真正发错会在发送后回读 conversation_id 暴露。
        if _recipient_ocr_enabled and not inbound_anchor and not special_name and _recipient_key(
                _recognize_recipient_heading(search, name)) != _recipient_key(name):
            return False
        if open_only and authorize is not None and not authorize():
            return False
        fresh_search = _recipient_search_field()
        if not fresh_search or fresh_search[0] != search[0]:
            return False
        # The caret blinks independently of a stable history result. For this
        # path select_row verifies the result, account and unique message again.
        # A retained query or a blinking caret is never proof of a match. A
        # read intake still needs the original chat, clock and full exchange.
        if fresh_search != search and not (inbound_anchor or intake):
            return False
        search_enter_frame = fresh_search
        return True

    def authorize_body_paste() -> bool:
        nonlocal search_paste_authorized
        foreground = _foreground_sample()
        if _is_recipient_picker(foreground):
            if phase == "search":
                reject_picker(foreground, "recipient_picker_before_search_paste")
            raise _RecipientUnverified("recipient_picker_before_body_paste")
        if phase == "search":
            search_paste_authorized = True
            return True
        if not search_guard:
            return True
        if prepare_draft and phase != "search":
            return False
        if phase == "chat" and recovery_dispatch and route != "recontact" and dispatch_guard is not None and not dispatch_guard():
            raise _ReplyRoundChanged()
        if phase == "chat" and authorize_before_paste is not None and not authorize_before_paste():
            if route == "recontact" and evidence is not None:
                evidence["unsent"] = True
            return False
        return phase == "search" or (
            phase == "chat" and recipient_still_current()
        )

    def on_step(message: str) -> None:
        nonlocal transcript, unread_row
        nonlocal heading, header_frame, search_before, search_enter_frame, search_pid, search_from_main, search_paste_authorized, phase
        nonlocal send_enter_dispatched, core_step, sent_after, message_watermark
        # The core's start message contains the entire body. Keep only the
        # structured start event and avoid the clipboard hint in step 3.
        if message.startswith("开始发送 ->"):
            return
        step, _, _ = message.partition(" ")
        if step in ("步骤0", "步骤1", "步骤2", "步骤3", "步骤4", "步骤5"):
            core_step = max(core_step, int(step[-1]))
        if step == "步骤0":
            heading = None
            header_frame = None
            phase = "search"
            search_enter_frame = None
            search_paste_authorized = False
            foreground = _foreground_sample()
            search_pid = foreground.get("foreground_pid")
            search_from_main = foreground.get("window_class", "").casefold() == "weworkwindow"
            if _is_recipient_picker(foreground):
                reject_picker(foreground, "recipient_picker_before_search")
        elif step == "步骤3" and _is_recipient_picker(_foreground_sample()):
            raise _RecipientUnverified("recipient_picker_before_send_enter")
        if step in ("步骤0", "步骤3") and dispatch_guard is not None and not dispatch_guard():
            raise _ReplyRoundChanged()
        if step == "步骤0":
            search_before = _recipient_search_field() if search_guard and strict_search else None
            if cursor_guard and search_before and not managed and not private_notice:
                if opening_pair:
                    unread_row = _opening_pair_row(opening_pair, search_before[0], draft_hint)
                else:
                    unread_row = _unread_row(store, cid, cursors_before, search_before[0])
            if (opening_pair or search_name == _UNNAMED_CHAT) and not unread_row:
                raise _RecipientUnverified("ambiguous_search_target")
        if step == "步骤1":
            phase = "chat"
            foreground = _foreground_sample()
            event("search_after_enter", foreground=foreground)
            picker_open = _is_recipient_picker(foreground)
            if picker_open:
                # A transient picker may close by itself. Never select a row
                # or send another key while the picker owns focus.
                if not search_pid or foreground.get("foreground_pid") != search_pid:
                    raise _RecipientUnverified("recipient_picker_open")
                for _ in range(5):
                    time.sleep(.10)
                    foreground = _foreground_sample()
                    if foreground.get("foreground_pid") != search_pid:
                        raise _RecipientUnverified("foreground_changed_after_search")
                    window_class = foreground.get("window_class", "").casefold()
                    if window_class == "weworkwindow":
                        break
                    if window_class != "weworkselectuser":
                        raise _RecipientUnverified("foreground_changed_after_search")
                else:
                    reject_picker(foreground, "recipient_picker_open")
            if search_enter_frame is not None and not unread_row and _recipient_search_field() == search_enter_frame:
                raise _RecipientUnverified("search_did_not_close")
            if cursor_guard:
                header_frame = _chat_header_frame()
                # A selected history row may still be rendering. Read once more
                # only in the same foreground window and original account.
                if (not header_frame and inbound_anchor and search_enter_frame
                        and win.win32gui.GetForegroundWindow() == search_enter_frame[0]
                        and _opening_account_matches(store, account)):
                    header_frame = _chat_header_frame()
                    event("history_header_recheck", recovered=bool(
                        header_frame and header_frame[0] == search_enter_frame[0]))
                if not header_frame:
                    event("history_verification_blocked", check="header_unavailable")
                    raise _RecipientUnverified("ambiguous_search_target")
                if not search_enter_frame or header_frame[0] != search_enter_frame[0]:
                    event("history_verification_blocked", check="window_changed")
                    raise _RecipientUnverified("ambiguous_search_target")
                after = _fresh_cursors(store, account)
                if cursors_before.get(cid, (0, 0, 0))[2] > 0:
                    # The UI can open before the local unread count has been committed.
                    if after == cursors_before:
                        after = _fresh_cursors(store, account)
                    if not _only_target_opened(cursors_before, after, cid):
                        event("history_verification_blocked", check="unread_mismatch")
                        raise _RecipientUnverified("ambiguous_search_target")
                elif inbound_anchor or opening_pair or intake:
                    if not _opening_account_matches(store, account):
                        event("history_verification_blocked", check="account_changed")
                        raise _RecipientUnverified("ambiguous_search_target")
                    if after != cursors_before:
                        event("history_verification_blocked", check="cursor_conflict",
                              target_changed=after.get(cid) != cursors_before.get(cid),
                              snapshot_empty=not after)
                        raise _RecipientUnverified("ambiguous_search_target")
                    if not same_anchor():
                        event("history_verification_blocked", check="anchor_changed")
                        raise _RecipientUnverified("ambiguous_search_target")
                    # The title can finish rendering after the matching bubble. Bind them
                    # only when both stay stable across the same read. Once bound, never
                    # replace the header during draft cleanup, paste or send.
                    for _ in range(2):
                        transcript = _chat_transcript(header_frame[0])
                        if not transcript:
                            break
                        visible = _read_recipient_ocr((transcript[1],), "zh-Hans-CN")
                        matched = verified_bubble(visible, transcript[1])
                        stable_chat = _chat_transcript(header_frame[0]) == transcript
                        current_header = _chat_header_frame()
                        if not current_header or current_header[0] != header_frame[0]:
                            raise _RecipientUnverified("foreground_changed_after_search")
                        if current_header != header_frame or not stable_chat:
                            event("history_view_changed", title_changed=current_header != header_frame)
                            header_frame = current_header
                            continue
                        if matched:
                            break
                        event("inbound_unmatched", line_sizes=[len("".join(line.split()))
                              for line in visible.splitlines()[:12]])
                        raise _RecipientUnverified("inbound_not_visible")
                    else:
                        raise _RecipientUnverified("inbound_not_stable")
                    if not transcript:
                        event("history_verification_blocked", check="transcript_unavailable")
                        raise _RecipientUnverified("inbound_not_visible")
                    if not same_anchor():
                        event("history_verification_blocked", check="anchor_changed_after_read")
                        raise _RecipientUnverified("ambiguous_search_target")
                    event("original_inbound_verified", inbound_id=(opening_pair or inbound_anchor or intake)[0])
            if verified_followup:
                # A reviewed private turn needs the actual chat pane throughout
                # the send. The wider title crop can include the search field.
                header_frame = _chat_header_frame()
                if not header_frame or not search_enter_frame or header_frame[0] != search_enter_frame[0]:
                    raise _RecipientUnverified("foreground_changed_after_search")
            elif guard and retry_missing_heading:
                # Search already proved which main window was used. Allow its
                # header to finish rendering without repeating any input.
                hwnd = search_before[0] if search_before else 0
                for attempt in range(6):
                    if attempt:
                        time.sleep(.10)
                    if not hwnd or win.win32gui.GetForegroundWindow() != hwnd:
                        raise _RecipientUnverified("foreground_changed_after_search")
                    if authorize is not None and not authorize():
                        raise _RecipientUnverified("changed_after_heading")
                    heading = _recipient_heading()
                    if win.win32gui.GetForegroundWindow() != hwnd or (heading and heading[0] != hwnd):
                        raise _RecipientUnverified("foreground_changed_after_search")
                    if heading:
                        break
            elif guard and not (intake and transcript and header_frame):
                # Read intake already has the pane-local header and conversation
                # frame. The wider title crop can also span the search field.
                heading = _recipient_heading()
            if guard and not heading and not verified_followup:
                # 2026-12-08 产品决定：标题识别整条路线不再参与发送判定。
                # 见 docs/收件人核验-OCR路线废弃-20261208.md。真实昵称里的 emoji、
                # 结尾 `.`、`℃`、U+3164 占位符让「绿色徽章 + 文字边界」这套像素判据
                # 必然失手，拦掉的不是错发而是正常客户（12-08 工厂 8 个会话零回复）。
                # 这里连日志都不再按 warning 记，避免把「截不到」当成异常信号；
                # 发错由发送后回读 message.db 的 conversation_id 兜底（send._find_new_sent）。
                log("recipient_heading_unavailable", level="debug", scope="send", route=route,
                    conv_id=cid, message_id=str(context.get("message_id") or ""))
            # 截到标题也不再调 OCR：这里唯一的用途是下面 recipient_still_current()
            # 的像素帧比对（挡会话在粘贴前被切走）。认字结果一律丢弃、不落库、不判定。

            if search_guard and not recipient_still_current():
                raise _RecipientUnverified("changed_after_heading")
            # 2026-12-15：进会话后立刻给标题区拍一帧指纹。工厂机 guard 全关
            # （_guard_recipient/_recipient_binding_enabled 都是 False），原来
            # 这里根本不截标题，于是第 2 步点击把会话切走也无人发现。指纹只在
            # 后面比对「有没有变」，不认字，不受 emoji/生僻昵称影响。
            if header_frame is None and use_native_search:
                header_frame = _chat_header_frame()
        if step == "步骤2" and header_frame is not None:
            # 清空草稿前（点击补丁刚点过输入框）会话就被切走时，在粘贴正文前
            # 中止：blocked 且未发出，稍后还能重试，绝不会发给别的会话。
            current_frame = _chat_header_frame()
            if current_frame is not None and current_frame != header_frame:
                raise _RecipientUnverified("heading_changed_before_send")
        if prepare_draft and step == "步骤2":
            if (authorize is not None and not authorize()) or not recipient_still_current():
                raise _RecipientUnverified("changed_after_preparation")
            raise _ExistingComposerPrepared()
        if search_guard and step == "步骤3":
            phase = "send"
            # 只挡「标题帧真的换了」——同一窗口的像素比对，不认字。
            # heading 为 None 表示这一轮压根没截到标题，必须静默放行，
            # 否则拦截只是从 heading_capture 挪到了「回车前」。
            if heading and _recipient_heading() not in (None, heading):
                raise _RecipientUnverified("heading_changed_before_send")
        elif capture_recipient and step == "步骤3":
            heading = _recipient_heading()
        if step == "步骤3" and header_frame is not None:
            current_frame = _chat_header_frame()
            if current_frame is not None and current_frame != header_frame:
                raise _RecipientUnverified("heading_changed_before_send")
        if step == "步骤3":
            phase = "send"
            if peer and not open_only:
                message_watermark = _local_message_watermark(store)
            sent_after = time.time()
        if step == "步骤4":
            send_enter_dispatched = send_enter_verified
        if step in ("步骤0", "步骤3", "步骤4"):
            event(f"core_{step[-1]}")
        if step == "步骤3":
            log_fn("步骤3 输入框校验通过")
        elif message.startswith("本轮失败：输入框校验"):
            log_fn("本轮失败：输入框校验")
        else:
            log_fn(message)

    if _misrouted_search_held(account, cid, search_name):
        if evidence is not None:
            evidence.update(unsent=True, misroute_hold=True)
        event("result", outcome="blocked", reason_code="recipient_misrouted_search_held")
        return "blocked", _RECIPIENT_BLOCKED, ""
    event("start")
    ready, detail = desktop_send_ready(route)
    if not ready:
        if evidence is not None:
            evidence["unsent"] = True
            evidence["deferred"] = "desktop"
        event("result", level="warning", outcome="blocked", reason_code="send_window_unavailable",
              duration_ms=int((monotonic() - started) * 1000))
        return "blocked", detail, ""
    if _picker_search_held(account, cid, search_name):
        if evidence is not None:
            evidence.update(unsent=True, picker_hold=True)
        event("result", outcome="blocked", reason_code="recipient_picker_search_held")
        return "blocked", _RECIPIENT_BLOCKED, ""
    if cursor_guard:
        cursors_before = _fresh_cursors(store, account)
        if exchange and (not same_anchor() or cid not in cursors_before or cursors_before[cid][2] != 0):
            return "blocked", _RECIPIENT_BLOCKED, ""
        if posted_opening:
            if (route != "opening_card_recovery" or not open_only or managed or not same_anchor()
                    or cid not in cursors_before or cursors_before[cid][2] != 0):
                return "blocked", _RECIPIENT_BLOCKED, ""
            opening_pair = posted_opening
            inbound_anchor = None
        if (inbound_anchor and cursors_before.get(cid, (0, 0, 0))[2] > 0
                and name != _UNNAMED_CHAT and _recipient_search_key(original_search)
                and not _picker_search_held(account, cid, original_search)
                and not _misrouted_search_held(account, cid, original_search)):
            # Preserve native contact navigation for a live unread chat. Only its own
            # cursor can release the send, even if the first match is a namesake.
            search_name = original_search
            inbound_anchor = None
        if (not unread_only and not inbound_anchor and route == "opening" and not managed and cursors_before
                and cursors_before.get(cid, (0, 0, 0))[2] == 0):
            opening_pair = _opening_clock_pair(store, account, cid)
        if (not completed_pair and route in ("auto", "recontact") and not managed and not binding and context.get("message_id")
                and cid in cursors_before and cursors_before[cid][2] == 0
                and (not inbound_anchor or inbound_anchor[0] != str(context["message_id"])
                     or (timed_recovery and timed_recovery[-2]))):
            opening_pair = timed_recovery or _timed_job_question(store, account, cid, context["message_id"])
            if opening_pair:
                inbound_anchor = None
        if (not inbound_anchor and not opening_pair and cid in cursors_before
                and cursors_before[cid][2] == 0):
            completed_pair = completed_pair or completed_anchor()
            opening_pair = completed_pair
        if opening_pair:
            hint = getattr(store, "_recovery_draft_hint", None)
            draft_hint = hint[2] if hint and hint[:2] == (cid, opening_pair[0]) else body
        if (inbound_opening and not inbound_anchor and not opening_pair and not unread_only
                and cid in cursors_before and cursors_before[cid][2] == 0):
            intake = _intake_exchange(store, account, cid, context["message_id"], confirmed_reply=confirmed_reply)
        if confirmed_reply and not intake:
            return "blocked", _RECIPIENT_BLOCKED, ""
        if ((inbound_anchor or opening_pair or intake) and not _opening_account_matches(store, account)) or (
                not inbound_anchor and not opening_pair and not intake and (cid not in cursors_before or cursors_before[cid][2] <= 0)):
            if evidence is not None:
                evidence.update(unsent=True, ambiguous_search=True)
            event("result", outcome="blocked", reason_code="ambiguous_search_no_unread")
            return "blocked", _RECIPIENT_BLOCKED, ""
    try:
        with _check_recipient_at_enter(True, authorize_enter, before_paste=authorize_body_paste,
                                       list_navigation=list_navigation, select_row=select_row):
            if open_only:
                # Attachment sends reuse the standard composer cleanup, stopping before any text paste.
                result = core_send.send(store, search_name, search_name, expect_id=cid, dry=not prepare_draft,
                                        verify_db=False, log=on_step)
            else:
                result = core_send.send(store, search_name, body, expect_id=cid if cid.startswith(("S:", "R:")) else "",
                                        verify_db=True, log=on_step)
    except _ExistingComposerPrepared:
        _recipient_cursor_frame = header_frame if cursor_guard else None
        _recipient_proof = (cid, heading)
        return "ready", "已核对企微会话和输入框", ""
    except _ReplyRoundChanged:
        if evidence is not None:
            evidence["unsent"] = True
            evidence["deferred"] = "round_changed"
        return "blocked", _RECOVERY_ROUND_CHANGED, ""
    except _RecipientUnverified as exc:
        stage = str(exc) or phase
        if evidence is not None and not send_enter_verified and core_step < 4:
            evidence["unsent"] = True
            if stage == "changed_after_heading" and core_step == 1 and route == "auto" and not cursor_guard:
                evidence["heading_before_paste"] = True
            if stage == "send" and (inbound_anchor or opening_pair) and not send_enter_dispatched:
                evidence["search_stuck"] = True
            elif stage in ("search", "search_did_not_close", "inbound_not_visible", "history_row_unverified",
                         "inbound_not_stable") or (inbound_anchor and stage in (
                             "ambiguous_search_target", "changed_after_heading")):
                evidence["search_stuck"] = True
            elif stage == "ambiguous_search_target":
                evidence["ambiguous_search"] = True
        event("result", level="warning", outcome="blocked", reason_code="recipient_unverified",
              verification_stage=stage, duration_ms=int((monotonic() - started) * 1000))
        if picker_seen_during_search and account and core_step < 2:
            rlog.hold_picker_search(account, cid, _picker_search_digest(search_name))
            if evidence is not None:
                evidence["picker_hold"] = True
        elif stage.startswith("recipient_picker_") and not send_enter_verified:
            if evidence is not None:
                evidence.update(unsent=True, deferred="desktop")
                if opening_picker_before_search_paste:
                    evidence["opening_picker_before_search_paste"] = True
            return "blocked", _RECIPIENT_PICKER_BLOCKED, ""
        detail = _RECIPIENT_BLOCKED
        if retry_missing_heading:
            detail = {
                "heading_capture": "未能截取企微会话标题，位置卡未发送",
                "heading_identity_unverified": "企微会话标题与目标收件人不匹配，位置卡未发送",
                "foreground_changed_after_search": "企微窗口在核对期间变化，位置卡未发送",
                "changed_after_heading": "企微会话或发送授权在核对期间变化，位置卡未发送",
                "changed_after_preparation": "企微会话或发送授权在核对期间变化，位置卡未发送",
            }.get(stage, detail)
        return "blocked", detail, ""
    except Exception as exc:
        event("result", level="warning", outcome="unknown", reason_code="sender_exception",
              exception_type=type(exc).__name__, duration_ms=int((monotonic() - started) * 1000))
        return "unknown", f"发送过程异常（{type(exc).__name__}），请核对实际落点", ""

    if open_only:
        if not prepare_draft and result.get("ok") and recipient_still_current():
            _recipient_cursor_frame = header_frame if cursor_guard else None
            _recipient_proof = (cid, heading)
            return "ready", "已核对企微会话", ""
        return "failed", _RECIPIENT_BLOCKED, ""

    observed_cid = result.get("conversation_id") or ""
    target_match = observed_cid == cid
    detail = str(result.get("detail") or "发送结果缺失")
    message_id = ""
    if observed_cid and not target_match:
        status, reason = "unknown", "wrong_conversation"
        detail = "回读发现消息落到其他会话，请核对实际落点"
        hold_confirmed_misroute(observed_cid)
    elif not result.get("ok") and (core_step >= 4 or send_enter_dispatched):
        status, reason = "unknown", "sender_failed_after_submit"
        detail = _POST_SUBMIT_UNVERIFIED
    elif not result.get("ok"):
        status, reason = "failed", "sender_failed"
        if detail.startswith("输入框校验"):
            reason = "input_validation_failed"
            detail = "输入框校验失败"
        elif detail.startswith("抢不到前台"):
            reason = "foreground_unavailable"
        elif "窗口持续隐藏" in detail:
            reason = "window_hidden"
    elif (full_readback and core_step >= 4) or (not target_match and route != "manual"):
        status, reason = "unknown", "target_conversation_missing"
        detail = _TARGET_RECEIPT_MISSING if core_step >= 4 else "未确认发送步骤和目标会话，请核对实际落点"
        # A late plain-text receipt needs the same cross-chat check as an opening.
        # Only trust rows newer than the pre-Enter watermark in this dispatch window.
        delayed_auto = (route == "auto" and core_step >= 4 and not observed_cid
                        and dispatch_after is not None and message_watermark is not None)
        if delayed_auto:
            full_readback = True
            sent_after = dispatch_after
        # Step 4 is emitted after the existing sender presses Enter, including
        # on accounts where the optional recipient hook is disabled.
        dispatched = send_enter_dispatched or (full_readback and core_step >= 4)
        if ((private_notice or full_readback or route in ("auto", "recontact")) and dispatched
                and readback_before is not None and _recipient_other(account, cid)):
            normalized = _normalize_outbound_text(body)
            for attempt in range(3 if full_readback else 1):
                if attempt:
                    time.sleep(0.35)
                    try:
                        refresh_store(store)
                    except (OSError, RuntimeError, sqlite3.Error):
                        continue
                if _recipient_account(store) != account:
                    break
                if full_readback:
                    if not observed_cid and hold_confirmed_misroute():
                        reason = "wrong_conversation"
                        detail = "回读发现消息落到其他会话，请核对实际落点"
                        break
                    after = _outbound_snapshot(store, cid, include_type_zero=True,
                                               sent_after=sent_after, sent_before=time.time())
                else:
                    after = (_outbound_snapshot(store, cid, fragmented_only=True, include_type_zero=True)
                             if private_notice else _outbound_snapshot(store, cid, fragmented_only=True))
                new_outbound = {mid: text for mid, text in (after or {}).items() if mid not in readback_before}
                candidates = [mid for mid, text in new_outbound.items() if text == normalized]
                if full_readback and any(":" in mid for mid in candidates):
                    reason = "wrong_conversation" if len(candidates) == 1 else "target_message_ambiguous"
                    detail = ("回读发现消息落到其他会话，请核对实际落点" if len(candidates) == 1
                              else _DUPLICATE_OUTBOUND)
                    break
                if len(new_outbound) == 1 and len(candidates) == 1:
                    if delayed_auto and (not candidates[0].isdecimal() or int(candidates[0]) <= message_watermark):
                        break
                    status = "sent"
                    reason = "target_message_confirmed" if delayed_auto else "fragmented_target_message_confirmed"
                    detail = "已发送并回读确认"
                    message_id = f"{cid}:{candidates[0]}"
                    target_match = True
                    break
                if len(new_outbound) > 1:
                    reason = "target_message_ambiguous"
                    if full_readback:
                        detail = _AMBIGUOUS_OUTBOUND
                    break
    else:
        after = (_outbound_snapshot(store, cid, include_type_zero=True)
                 if private_notice or full_readback else _outbound_snapshot(store, cid))
        normalized = _normalize_outbound_text(body)
        candidates = [mid for mid, text in (after or {}).items()
                      if readback_before is not None and mid not in readback_before and text == normalized]
        if len(candidates) == 1:
            status, reason = "sent", "target_message_confirmed"
            message_id = f"{cid}:{candidates[0]}"
        else:
            status = "unknown"
            reason = ("snapshot_unavailable" if readback_before is None or after is None
                      else "target_message_ambiguous" if candidates else "target_message_missing")
            detail = "未回读到目标会话中唯一的新消息，请核对实际落点"
    if evidence is not None and status == "failed" and core_step < 3 and not send_enter_dispatched:
        evidence["unsent"] = reason in ("foreground_unavailable", "input_validation_failed", "window_hidden")
    if cursor_guard and status == "sent":
        _recipient_cursor_frame = header_frame
        _recipient_proof = (cid, heading)
    elif guard and status == "sent" and heading:
        _recipient_proof = (cid, heading)
    elif capture_recipient and status == "sent" and heading and _recipient_heading() == heading:
        _recipient_proof = (cid, heading)
    if (capture_recipient and evidence is not None and status == "sent" and message_id
            and header_frame and _chat_header_frame() == header_frame):
        # The exact outbox ID establishes who received the text. The unchanged
        # chat frame only carries that evidence to the card in this open chat.
        evidence["confirmed_card_frame"] = header_frame
    event("result", level="info" if status == "sent" else "warning", outcome=status, reason_code=reason,
          has_conversation=bool(observed_cid), target_match=target_match, outbound_id=message_id.rpartition(":")[2],
          duration_ms=int((monotonic() - started) * 1000))
    return status, detail, message_id


def _send_media(store: Store, cid: str, name: str, log_fn, *, route: str, authorize=None) -> tuple[str, str]:
    if not _recipient_unchanged(store, cid):
        return "blocked", _RECIPIENT_BLOCKED
    ready, detail = desktop_send_ready(route)
    if not ready:
        return "blocked", detail
    vetoed = False

    def permitted() -> bool:
        nonlocal vetoed
        vetoed = not (_recipient_unchanged(store, cid) and (authorize is None or authorize()))
        return not vetoed

    if authorize is not None and not permitted():
        return "blocked", _RECIPIENT_BLOCKED
    guarded = _recipient_guard_enabled(cid) or _recipient_proof is not None or authorize is not None
    with _check_recipient_at_enter(guarded, permitted, before_paste=permitted if guarded else None):
        ok, detail = core_send.paste_media(name, log=log_fn)
    if vetoed:
        return "blocked", _RECIPIENT_BLOCKED
    return ("sent" if ok else "unknown"), str(detail)


def _send_location_to_recipient(store: Store, cid: str, *args, authorize=None, authorize_enter=None,
                                confirmed_frame=None, **kwargs):
    ready, detail = desktop_send_ready("health")
    if not ready:
        return False, detail
    frame = _chat_header_frame()
    if frame is None:
        return False, _RECIPIENT_BLOCKED
    if confirmed_frame is not None and confirmed_frame != frame:
        return False, _RECIPIENT_BLOCKED
    vetoed = False
    input_unverified = False

    def permitted(check) -> bool:
        nonlocal vetoed
        vetoed = not ((check is None or check())
                      and (confirmed_frame is not None or _recipient_unchanged(store, cid))
                      and _chat_header_frame() == frame)
        return not vetoed

    if not permitted(authorize):
        return False, _RECIPIENT_BLOCKED
    click = win.click

    def click_composer(_x: int, _y: int) -> None:
        nonlocal input_unverified
        # Redirect the card sender's existing click to the same input box
        # detector used for text. The old ratio can hit the conversation list.
        box = compat.input_box_rect(frame[0])
        if not box:
            input_unverified = True
            raise _RecipientUnverified
        if not permitted(None):
            raise _RecipientUnverified
        left, top, right, bottom = box
        click((left + right) // 2, (top + bottom) // 2)

    with _check_recipient_at_enter(True, lambda: permitted(authorize_enter or authorize),
                                   before_paste=lambda: permitted(authorize)):
        win.click = click_composer
        try:
            ok, detail = location_card.send_card(*args, **kwargs)
        finally:
            win.click = click
    if input_unverified:
        return False, _LOCATION_INPUT_UNVERIFIED
    return (False, _RECIPIENT_BLOCKED) if vetoed else (ok, detail)


def _send_dify_media(store: Store, cid: str, step: dict, log_fn) -> tuple[str, str]:
    """Use the existing media sender and require target conversation readback."""
    me = store.self_id()
    if not me or me == "unknown":
        return "failed", "无法核验本机企微账号"
    kinds = (3, 13) if step["type"] == "image" else (43, 49)

    def sent_ids() -> set[str]:
        return {str(msg["id"]) for msg in store.messages(cid, 40)
                if msg.get("id") and msg.get("sender_id") == me and msg.get("type") in kinds}

    before = sent_ids()
    status, detail = _send_media(store, cid, step["name"], log_fn, route="dify")
    if status == "blocked":
        return status, detail
    if status != "sent" or len(sent_ids() - before) != 1:
        return "unknown", "未回读到目标会话中唯一的新媒体消息，请核对实际发送"
    return "sent", str(detail)


def _media_outbound_snapshot(store: Store, cid: str, kind: str) -> set[str] | None:
    try:
        me = store.self_id()
        if not isinstance(me, str) or me in ("", "unknown"):
            return None
        con = store._conn("message.db")
        if con is None:
            return None
        # 2026-11-25 实测修正：本版企微把「粘贴发送的视频」落成 content_type=23
        # （内容里直接带 `/安检.mp4` 文件名），图片落成 14。原来只查 43/49，
        # 于是视频其实已经到达、回读却永远读不到，开场被硬生生截断在视频那一步。
        # 保留开场历史口径。手动图片按采集器的类型表核对，排除引用回复 14。
        kinds = (3, 13, 29, 41, 104) if kind == "manual_image" else (3, 13, 14) if kind == "image" else (23, 43, 49)
        placeholders = ",".join("?" * len(kinds))
        with closing(con):
            return {str(row[0]) for row in con.execute(
                f"SELECT message_id FROM message_table WHERE conversation_id=? AND sender_id=? "
                f"AND content_type IN ({placeholders}) ORDER BY send_time DESC,message_id DESC LIMIT 100",
                (cid, me, *kinds),
            )}
    except Exception:
        return None


def _send_agent_media(store: Store, cid: str, name: str, kind: str, log_fn, *, route: str, authorize=None) -> tuple[str, str]:
    status, detail, _ = _send_agent_media_readback(store, cid, name, kind, log_fn, route=route, authorize=authorize)
    return status, detail


def _send_agent_media_readback(store: Store, cid: str, name: str, kind: str, log_fn, *, route: str,
                               authorize=None) -> tuple[str, str, str]:
    before = _media_outbound_snapshot(store, cid, kind)
    if before is None:
        return "failed", "媒体目标会话回读不可用，本次未执行媒体发送", ""
    status, detail = (_send_media(store, cid, name, log_fn, route=route) if authorize is None
                      else _send_media(store, cid, name, log_fn, route=route, authorize=authorize))
    if status != "sent":
        return status, detail, ""
    # 视频要等企微转码/写库，回车后不一定立刻能回读到：最多等 2 秒（4 次 × 0.5s）。
    # 只认「恰好新增 1 条」——多出来说明有别的媒体在动，按不确定处理。
    for attempt in range(4):
        try:
            refresh_store(store)
            after = _media_outbound_snapshot(store, cid, kind)
        except Exception:
            after = None
        new_ids = after - before if after is not None else set()
        if len(new_ids) == 1:
            return "sent", detail, f"{cid}:{next(iter(new_ids))}"
        if attempt < 3:
            time.sleep(0.5)
    return "unknown", "未回读到目标会话中唯一的新媒体消息，请人工核对，不自动重发", ""


def _reply_source_identity() -> tuple:
    return getattr(_brain, "reply_provider", None), getattr(_brain, "reply_mode_generation", None)


def _reply_plan_identity(cfg: dict, hint: str, account: str) -> str:
    describe = getattr(_brain, "plan_identity", None)
    identity = describe() if callable(describe) else None
    if not isinstance(identity, dict):
        return ""
    return sha256(json.dumps([account, hint, cfg, identity], ensure_ascii=False,
                             sort_keys=True, default=str).encode("utf-8")).hexdigest()


def _hide_ghost_windows() -> int:
    """隐藏「可见但整块纯黑」的 WeWorkWindow——企微切换账号留下的残留实例。

    2026-11-25 现场：两个 WeWorkWindow 同时可见，旧实例 1180×694 但 PrintWindow
    亮度 0.0（纯黑），盖在真窗口 1044×694（亮度 227）上面。后果是所有按屏幕坐标
    的点击都打在黑窗口上，表现为「窗口明明开着却发不出去 / 设备注点不动」。
    只隐藏不杀进程（可逆），且只在存在 ≥2 个窗口时动手，避免把唯一窗口也藏了。
    """
    hidden = 0
    try:
        import ctypes
        from ctypes import wintypes as wt

        user32 = ctypes.WinDLL("user32", use_last_error=True)
        found: list[tuple[int, int, int]] = []

        @ctypes.WINFUNCTYPE(wt.BOOL, wt.HWND, wt.LPARAM)
        def _cb(hwnd, _):
            buf = ctypes.create_unicode_buffer(64)
            user32.GetClassNameW(hwnd, buf, 64)
            if buf.value == "WeWorkWindow" and user32.IsWindowVisible(hwnd):
                rect = wt.RECT()
                user32.GetWindowRect(hwnd, ctypes.byref(rect))
                w, h = rect.right - rect.left, rect.bottom - rect.top
                if w > 400 and h > 300:
                    found.append((hwnd, w, h))
            return True

        user32.EnumWindows(_cb, None)
        if len(found) < 2:
            return 0
        for hwnd, w, h in found:
            if not win._renders_content(hwnd, w, h):
                user32.ShowWindow(hwnd, 0)  # SW_HIDE
                hidden += 1
    except Exception:  # noqa: BLE001
        return hidden
    return hidden


def _sequence_block_reason(cid: str, cfg: dict, source: tuple, store: Store, name: str) -> str:
    if cid in remote_cfg.takeover_sessions():
        return "会话已被人工接管，停止后续介绍"
    if cid in remote_cfg.abandoned_sessions():
        return "客户已流失，停止后续介绍"
    if cfg.get("_reply_mode_enabled") and not _check_reply_mode("online"):
        return "回复来源尚未就绪，停止后续介绍"
    if _reply_source_identity() != source:
        return "回复来源已切换，停止旧介绍"
    try:
        me = store.self_id()
        binding = remote_cfg.recipient_bindings(me).get(cid) if _recipient_binding_enabled and isinstance(me, str) else None
        if binding:
            term, _ = _resolve_recipient(store, cid, binding)
            return "" if term and binding["status"] == "verified" else _RECIPIENT_BLOCKED
        if _recipient_guard_enabled(cid):
            return "" if _recipient_term_for_send(store, cid, allow_session=not _recipient_binding_enabled) else _RECIPIENT_BLOCKED
        # 2026-12-15 用户确认：不再按同名联系人数量拦发送（搜索落到最近会话，
        # 发送后回读 message.db 核对落点），这里只保留接管/流失/来源等约束。
    except Exception:
        return "联系人搜索信息不可读，停止介绍"
    return ""


def _send_dify_plan(store: Store, name: str, cid: str, plan: list[dict], log_fn, *, evidence=None,
                    dispatch_guard=None, recovery_dispatch: bool = False,
                    on_confirmed=None) -> tuple[str, str, int]:
    """Execute each server-supplied step after its delay, stopping on uncertain delivery."""
    global _last_reply_at
    if _conv_kind(cid) != "single":
        return "blocked", "自动回复仅限私聊", 0
    status, detail, confirmed = "failed", "未发送", 0
    for step in plan:
        if step["delay_ms"]:
            time.sleep(step["delay_ms"] / 1000)
        if cid in remote_cfg.takeover_sessions() or cid in remote_cfg.abandoned_sessions():
            return "failed", "会话已接管或结束", confirmed
        _last_reply_at = time.time()
        receipt = ""
        if step["type"] == "text":
            status, detail, receipt = _send_text(store, name, cid, step["content"], route="dify", log_fn=log_fn,
                                         evidence=evidence, dispatch_guard=dispatch_guard, recovery_dispatch=recovery_dispatch)
        else:
            if dispatch_guard and not dispatch_guard():
                return "blocked", "来信、账号或回复配置已变化", confirmed
            status, detail = _send_dify_media(store, cid, step, log_fn)
        if status != "sent":
            break
        confirmed += 1
        if on_confirmed:
            on_confirmed(receipt)
    return status, detail, confirmed


def _send_faq_plan(store: Store, cfg: dict, name: str, cid: str, plan: list[dict], log_fn, *,
                   authorize_asset, source: tuple | None = None, evidence=None, dispatch_guard=None,
                   recovery_dispatch: bool = False) -> tuple[str, str, int]:
    """Execute the saved FAQ sequence against the same verified direct conversation."""
    global _last_reply_at
    if _conv_kind(cid) != "single":
        return "blocked", "自动回复仅限私聊", 0
    if source is None:
        source = _reply_source_identity()
    account = _recipient_account(store)
    binding = deepcopy(remote_cfg.recipient_bindings(account).get(cid)) if account and _recipient_binding_enabled else None
    reason = _sequence_block_reason(cid, cfg, source, store, name)
    if reason:
        return "blocked", reason, 0
    status, detail, _ = _send_text(
        store, name, cid, plan[0]["content"], route="auto", log_fn=log_fn, require_recipient=True,
        evidence=evidence, dispatch_guard=dispatch_guard, recovery_dispatch=recovery_dispatch,
    )
    if status != "sent":
        return status, detail, 0
    proof = _recipient_proof
    # 开场是多段连发，中途被切走代价最大，所以这里仍要求证据：
    #   有 proof 就必须 cid 对得上；没有 proof 时，只有 OCR 开启才拦（拿不到
    #   基准属保守拒绝），OCR 关闭时视为无法取证放行。
    if (proof and proof[0] != cid) or (not proof and _recipient_ocr_enabled):
        return "blocked", _RECIPIENT_BLOCKED, 1

    def authorized() -> bool:
        return bool(
            account and _recipient_account(store) == account
            and _reply_source_identity() == source
            and cid not in remote_cfg.takeover_sessions() and cid not in remote_cfg.abandoned_sessions()
            and (not _recipient_ocr_enabled or (proof and proof[0] == cid and _recipient_proof == proof))
            and (not _recipient_binding_enabled or (
                remote_cfg.recipient_binding_account_active(account)
                and remote_cfg.recipient_bindings(account).get(cid) == binding
            ))
            and (not _recipient_ocr_enabled or _recipient_heading() == proof[1])
        )

    confirmed = 1
    for step in plan[1:]:
        try:
            if step["delay_ms"]:
                time.sleep(step["delay_ms"] / 1000)
            reason = _sequence_block_reason(cid, cfg, source, store, name)
            if reason or not authorized():
                return "blocked", reason or _RECIPIENT_BLOCKED, confirmed
            kind, filename = step["type"], step["name"]
            label = "图片" if kind == "image" else "视频"
            alias = re.fullmatch(r"dify-asset-[1-9]\d*-([a-f0-9]{64})\.(jpe?g|png|mp4)", filename)
            if not alias or (kind == "video") != (alias[2] == "mp4"):
                return "failed", f"{label}素材引用无效", confirmed
            ready, detail = media_fetch.ensure_media(
                filename, label, base_url=(cfg.get("bridge_server") or "").strip(),
                token=(cfg.get("bridge_token") or "").strip(), log=log_fn,
            )
            if not ready:
                return "failed", f"{label}素材未就绪：{detail}", confirmed
            path = media_fetch.local_file(filename)
            if path is None or sha256(path.read_bytes()).hexdigest() != alias[1]:
                return "failed", f"{label}素材校验失败", confirmed
            if not authorize_asset(filename):
                return "blocked", f"{label}已失效，或暂时无法核对问答素材计划", confirmed
            reason = _sequence_block_reason(cid, cfg, source, store, name)
            if reason or not authorized():
                return "blocked", reason or _RECIPIENT_BLOCKED, confirmed
            _last_reply_at = time.time()
            status, detail = _send_agent_media(store, cid, filename, kind, log_fn, route="faq", authorize=authorized)
        except Exception as exc:
            return "unknown", f"问答素材发送异常（{type(exc).__name__}），请核对实际落点", confirmed
        if status != "sent":
            return status, detail, confirmed
        confirmed += 1
    return "sent", "已回读目标会话的问答文字及对应类型的媒体消息", confirmed


def _location_value(card: object) -> dict | None:
    if not isinstance(card, dict):
        return None
    try:
        if isinstance(card.get("lng"), bool) or isinstance(card.get("lat"), bool):
            return None
        lng, lat = float(card["lng"]), float(card["lat"])
        name, address = card.get("name"), card.get("address")
        if (not math.isfinite(lng) or not math.isfinite(lat) or not lng or not lat
                or abs(lng) > 180 or abs(lat) > 90 or not isinstance(name, str) or not name.strip()
                or not isinstance(address, str) or not address.strip()):
            return None
        return {"lng": lng, "lat": lat, "name": name.strip(), "address": address.strip()}
    except (KeyError, TypeError, ValueError, OverflowError):
        return None


def _location_navigation_text(point: dict) -> str:
    return f"{point['name']}：{point['address']}\n导航：https://uri.amap.com/marker?position={point['lng']},{point['lat']}"


def _location_outbound(store: Store, cid: str, text_id: str, *,
                       seconds_after_text: int | None = None) -> dict[str, bytes] | None:
    account = _recipient_account(store)
    prefix = cid + ":"
    if (not account or (seconds_after_text is not None and not text_id)
            or (text_id and (not text_id.startswith(prefix) or not text_id[len(prefix):]))):
        return None
    try:
        con = store._conn("message.db")
        if con is None:
            return None
        with closing(con):
            if not text_id:
                rows = con.execute("""SELECT message_id,content FROM message_table WHERE conversation_id=? AND CAST(sender_id AS TEXT)=?
                    AND content_type IN (6,48) ORDER BY send_time DESC,message_id DESC LIMIT 100""", (cid, account)).fetchall()
                return {str(mid): body for mid, body in rows}
            stamp_sql = "send_time"
            if seconds_after_text is not None:
                # Compare both sides in milliseconds to preserve ordering across units.
                stamp_sql = f"""CASE WHEN typeof(send_time) NOT IN ('real','integer') OR send_time<=0 THEN NULL
                                     WHEN send_time>{_MAX_WECOM_SECONDS_TIMESTAMP} THEN send_time
                                     ELSE send_time*1000 END"""
            text = con.execute(f"""SELECT {stamp_sql},message_id FROM message_table WHERE conversation_id=? AND CAST(sender_id AS TEXT)=?
                 AND message_id=? AND content_type IN (0,2,573)""", (cid, account, text_id[len(prefix):])).fetchone()
            if text is None or (seconds_after_text is not None and not isinstance(text[0], (int, float))):
                return None
            limit_by_time = ""
            args = (cid, account, *text)
            if seconds_after_text is not None:
                limit_by_time = f" AND ({stamp_sql})<=?"
                args += (text[0] + seconds_after_text * 1000,)
            rows = con.execute(f"""SELECT message_id,content FROM message_table WHERE conversation_id=? AND CAST(sender_id AS TEXT)=?
                AND content_type IN (6,48) AND (({stamp_sql}),message_id)>(?,?){limit_by_time}
                ORDER BY ({stamp_sql}) DESC,message_id DESC LIMIT 101""", args).fetchall()
            if len(rows) > 100:
                return None
            return {str(mid): body for mid, body in rows}
    except (OSError, sqlite3.Error):
        return None


def _matching_location(body: bytes, card: dict) -> bool:
    address, name = (card[key].encode("utf-8") for key in ("address", "name"))
    prefix = (b"\x09" + struct.pack("<d", card["lng"]) + b"\x11" + struct.pack("<d", card["lat"])
              + b"\x1a" + location_card._varint(len(address)) + address
              + b"\x22" + location_card._varint(len(name)) + name)
    return isinstance(body, bytes) and body.startswith(prefix) and body[len(prefix):len(prefix)+1] in (b"", b"\x29")


def _matching_historical_location(body: bytes, card: dict) -> bool:
    if _matching_location(body, card):
        return True
    coords = b"\x09" + struct.pack("<d", card["lng"]) + b"\x11" + struct.pack("<d", card["lat"])
    if not isinstance(body, bytes) or not body.startswith(coords):
        return False
    offset = len(coords)
    for key, tag in (("address", 0x1a), ("name", 0x22)):
        if offset >= len(body) or body[offset] != tag:
            return False
        offset += 1
        length = 0
        for shift in range(0, 21, 7):
            if offset >= len(body):
                return False
            byte = body[offset]
            offset += 1
            length |= (byte & 0x7f) << shift
            if byte < 0x80:
                break
        else:
            return False
        if not length or offset + length > len(body):
            return False
        try:
            saved = body[offset:offset + length].decode("utf-8")
        except UnicodeError:
            return False
        punctuation = str.maketrans("", "", "()、,，")
        if unicodedata.normalize("NFKC", saved).translate(punctuation) != unicodedata.normalize(
                "NFKC", card[key]).translate(punctuation):
            return False
        offset += length
    return body[offset:offset + 1] in (b"", b"\x29")


def _opening_account_matches(store: Store, account: str) -> bool:
    try:
        current = find_data_dir()
        return bool(current and store.data_dir.resolve() == current.resolve() and _recipient_account(store) == account)
    except (OSError, RuntimeError, KeyError, AttributeError):
        return False


def _opening_card_guard(store: Store, cid: str, account: str, source: tuple, version: str, seq: int,
                        confirmed_frame=None, posted=None, gap_current=None):
    proof = _recipient_proof
    bound = _recipient_binding_enabled
    binding = deepcopy(remote_cfg.recipient_bindings(account).get(cid)) if bound else None
    checked = float("-inf")

    def locally_allowed() -> bool:
        if confirmed_frame is not None:
            same_session = confirmed_frame == _chat_header_frame()
        else:
            same_session = bool(proof and proof[0] == cid and proof == _recipient_proof)
        return bool(same_session
                    and _opening_account_matches(store, account) and _reply_source_identity() == source
                    and (gap_current is None or gap_current())
                    and (not posted or _posted_opening(store, account, cid, posted[5], posted[3]) == posted)
                    and _recipient_binding_enabled == bound
                    and (not bound or (remote_cfg.recipient_binding_account_active(account)
                                       and remote_cfg.recipient_bindings(account).get(cid) == binding))
                    and cid not in remote_cfg.takeover_sessions() and cid not in remote_cfg.abandoned_sessions())

    def allowed(*, renew: bool = False) -> bool:
        nonlocal checked
        if not locally_allowed():
            return False
        if renew or monotonic() - checked >= 4:
            if _brain.opening_card_permission(cid, version, seq) != "allow":
                return False
            checked = monotonic()
        return locally_allowed() and desktop_send_ready("health")[0]

    return allowed, lambda: allowed(renew=True)


def _send_opening_card(store: Store, cid: str, card: dict, before: dict[str, bytes], text_id: str,
                       authorize, authorize_enter, *, confirmed_frame=None) -> tuple[str, str, str]:
    ready, detail = desktop_send_ready("health")
    if not ready:
        return "deferred", detail, ""
    pasted = False

    def before_enter():
        nonlocal pasted
        pasted = True
        return authorize_enter()

    try:
        ok, detail = _send_location_to_recipient(store, cid, card["lng"], card["lat"], card["address"], card["name"],
                                                 authorize=authorize, authorize_enter=before_enter,
                                                 confirmed_frame=confirmed_frame,
                                                 log=lambda value: log(f"    {value}"))
    except Exception as exc:
        return "unknown", f"位置卡发送异常（{type(exc).__name__}），需核对落点", ""
    if not ok:
        if pasted or detail == "企微窗口持续隐藏，位置卡发送中止":
            return "unknown", "位置卡可能留在输入框或已发送，需核对落点", ""
        if detail in (_RECIPIENT_BLOCKED, _LOCATION_INPUT_UNVERIFIED):
            return "deferred", detail, ""
        if detail in {"没找到企业微信窗口", "抢不到前台，位置卡中止", "写剪贴板失败",
                      "企微窗口持续隐藏，位置卡中止"}:
            return "blocked", detail, ""
        return "unknown", detail, ""
    for attempt in range(4):
        try:
            refresh_store(store)
            after = _location_outbound(store, cid, text_id)
        except Exception:
            after = None
        delta = after.keys() - before.keys() if after is not None else set()
        if len(delta) == 1:
            mid = next(iter(delta))
            if _matching_location(after[mid], card):
                return "sent", "目标会话已回读到位置卡", f"{cid}:{mid}"
        if attempt < 3:
            time.sleep(0.5)
    return "unknown", "未回读到目标会话中唯一匹配的位置卡，需核对落点", ""


def _report_opening_card(cid: str, seq: int, status: str, detail: str, message_id: str) -> None:
    trace = _brain.log_receipt(cid, seq, "location", "sent" if status == "sent" else "failed", "" if status == "sent" else detail)
    _brain.log_delivery(trace, status if status in {"sent", "unknown"} else "failed",
                        session_key=cid, detail=detail, message_id=message_id)


def _opening_card_matches(cid: str, card: dict, outbound: dict[str, bytes], *, historical=False) -> list[str]:
    used = rlog.opening_card_evidence(cid)
    matches = _matching_historical_location if historical else _matching_location
    return [f"{cid}:{mid}" for mid, body in outbound.items()
            if f"{cid}:{mid}" not in used and matches(body, card)]


def _attempt_opening_card(store: Store, cid: str, seq: int, version: str, text_id: str, card: dict,
                          authorize, authorize_enter, *, confirmed_frame=None) -> str:
    global _last_reply_at
    if not rlog.begin_opening_card(cid, seq, version):
        return "blocked"
    try:
        refresh_store(store)
        before = _location_outbound(store, cid, text_id)
    except Exception:
        before = None
    matches = _opening_card_matches(cid, card, before or {}, historical=True)
    if len(matches) == 1:
        status, detail, message_id = "sent", "目标会话已有该位置卡", matches[0]
    elif matches:
        status, detail, message_id = "unknown", "目标会话已有多条匹配位置卡，需核对落点", ""
    elif before is None:
        status, detail, message_id = "deferred", "招聘文字的原发送记录暂不可核对，位置卡未执行", ""
    else:
        _last_reply_at = time.time()
        status, detail, message_id = _send_opening_card(
            store, cid, card, before, text_id, authorize, authorize_enter, confirmed_frame=confirmed_frame)
    rlog.finish_opening_card(cid, seq, version, "ready" if status == "blocked" else status, detail, message_id)
    if status == "sent" and not matches:
        _remember_opening_screen(message_id, confirmed_frame)
    _report_opening_card(cid, seq, status, detail, message_id)
    return status


_opening_followup_report_at = 0.0
_opening_followup_reported: dict[tuple, float] = {}


def _report_opening_followups(store: Store, account: str) -> None:
    global _opening_followup_report_at
    if not _brain or _brain.reply_provider != "agent" or time.monotonic() < _opening_followup_report_at:
        return
    _opening_followup_report_at = time.monotonic() + 30
    opening = _brain.opening()
    policy = opening.get("opening_recontact")
    version = opening.get("version")
    items = opening.get("items", [])
    if not isinstance(policy, dict) or policy.get("account_id") != account or not version or len(items) != 2:
        return
    seq = policy.get("card_seq")
    enabled_at = policy.get("enabled_at")
    card = _location_value(items[1].get("location"))
    if not card or items[1].get("seq") != seq or type(enabled_at) is not int:
        return
    try:
        rows = rlog.opening_followup_cards(version, seq, max(enabled_at / 1000, time.time() - 86400))
        con = store._conn("message.db")
        if con is None:
            return
        rounds, reported, visible = [], [], set()
        with closing(con):
            for row in rows:
                cid, text_id, card_id = row["conv_id"], row["text_id"], row["message_id"]
                turn = str(row["trigger_id"])
                key = (account, version, enabled_at, cid, turn, text_id, card_id if row["state"] == "sent" else "")
                visible.add(key)
                if (_opening_followup_reported.get(key, 0) > time.monotonic() or len(rounds) >= 20
                        or not _recipient_other(account, cid)):
                    continue
                prefix = cid + ":"
                if not turn.isascii() or not turn.isdecimal() or not text_id.startswith(prefix):
                    continue
                outgoing_text = text_id[len(prefix):]
                if not outgoing_text.isascii() or not outgoing_text.isdecimal() or int(outgoing_text) <= int(turn):
                    continue
                outgoing_card = card_id[len(prefix):] if row["state"] == "sent" and card_id.startswith(prefix) else ""
                if row["state"] == "sent" and not outgoing_card:
                    continue
                outgoing = {str(mid): (send_time, kind, body) for mid, send_time, kind, body in con.execute(
                    """SELECT message_id,send_time,content_type,content FROM message_table
                       WHERE conversation_id=? AND sender_id=? AND message_id IN (?,?)""",
                    (cid, account, outgoing_text, outgoing_card))}
                text_receipt = outgoing.get(outgoing_text)
                if (not text_receipt or text_receipt[1] not in (0, 2, 573)
                        or _opening_outbound_text(text_receipt[2]) != _normalize_outbound_text(items[0]["content"])):
                    continue
                started = _to_ts(text_receipt[0]) * 1000
                if started < enabled_at:
                    continue
                delivered = None
                if outgoing_card:
                    card_receipt = outgoing.get(outgoing_card)
                    if not card_receipt or card_receipt[1] not in (6, 48) or not _matching_historical_location(card_receipt[2], card):
                        continue
                    delivered = _to_ts(card_receipt[0]) * 1000
                    if delivered < started or not outgoing_card.isascii() or not outgoing_card.isdecimal():
                        continue
                    if int(outgoing_card) <= int(outgoing_text):
                        continue
                rounds.append({"session_key": cid, "inbound_id": turn, "card_seq": seq,
                               "started_at": started, "delivered_at": delivered, "card_id": outgoing_card})
                reported.append(key)
        for key in _opening_followup_reported.keys() - visible:
            del _opening_followup_reported[key]
        if rounds and _opening_account_matches(store, account) and _brain.report_opening_followup(version, policy, rounds):
            # Reconcile acknowledged receipts periodically, including a server
            # restart or a missing job. New receipts keep their normal cadence.
            _opening_followup_reported.update(dict.fromkeys(reported, time.monotonic() + 900))
    except (OSError, TypeError, ValueError, sqlite3.Error) as exc:
        log(f"    [开场复聊] 回执待核对：{exc}")


def _delayed_card_anchor(store, account, row, opening):
    """Only a never-attempted card after an exact, latest opening can outlive the normal retry window."""
    cid, text_id = row["conv_id"], row["text_id"]
    if (row["state"] not in ("ready", "held") or row["attempts"] or row["message_id"]
            or not row["trigger_id"] or _recipient_binding_enabled or rlog._queue_account != account
            or not 0 <= time.time() - row["created_at"] <= VERIFIED_OPENING_CARD_MAX_AGE
            or not _recipient_other(account, cid) or not _opening_account_matches(store, account)
            or row["version"] != opening.get("version") or len(opening.get("items", [])) != 2
            or opening["items"][1].get("kind") != "location" or opening["items"][1].get("seq") != row["seq"]
            or cid in remote_cfg.takeover_sessions() or cid in remote_cfg.abandoned_sessions()):
        return None
    expected = _first_opening_text(opening)
    with rlog._welcome_conn() as db:
        trigger = db.execute("""SELECT msg_time FROM reply_log l WHERE conv_id=? AND message_id=?
            AND status='held' AND scene='开场' AND last_step='recipient-blocked' AND attempts=0
            AND NOT EXISTS (SELECT 1 FROM reply_log n WHERE n.conv_id=l.conv_id
                            AND (n.msg_time,n.id)>(l.msg_time,l.id))
            AND NOT EXISTS (SELECT 1 FROM reply_queue_overrides o WHERE o.account_id=?
                            AND o.conv_id=l.conv_id AND o.paused=1)
            AND EXISTS (SELECT 1 FROM reply_log receipt WHERE receipt.conv_id=l.conv_id
                        AND receipt.message_id=? AND receipt.status='sent'
                        AND receipt.last_step='sent-confirmed' AND receipt.reply_text=?)""",
            (cid, row["trigger_id"], account, f"opening:{opening['items'][0]['seq']}:{text_id}", expected)).fetchone()
    if not trigger:
        return None
    posted = _posted_opening(store, account, cid, text_id, expected)
    return posted if posted and trigger[0] <= posted[2] else None


def _intake_card_current(store, account, row, opening):
    """A card for a recovered Agent reply belongs only to that exact, unchanged turn."""
    cid = row["conv_id"]
    mid = row["trigger_id"].rsplit(":", 1)[-1]
    peer = _recipient_other(account, cid)
    if not peer or rlog._queue_account != account:
        return False
    with rlog._welcome_conn() as db:
        turn = db.execute("""SELECT msg_time,reply_text FROM reply_log selected
            WHERE conv_id=? AND message_id=? AND status='sent' AND last_step='sent-confirmed' AND scene='Agent'
            AND NOT EXISTS (SELECT 1 FROM reply_queue_overrides WHERE account_id=? AND conv_id=selected.conv_id
                            AND paused=1)""", (cid, mid, account)).fetchone()
    if not turn:
        return False
    messages = _delivery_history(store, account, cid, mid, turn[0])
    if not messages or len(messages) != 3:
        return False
    _, reply, body = messages
    _, term, conflict = _recipient_search_choice(store, cid, allow_session=not _recipient_binding_enabled)
    return (term and not conflict and not _search_needs_cursor(store, account, peer, term)
            and reply[2] == body[2] == account and reply[3] in (0, 2, 573) and body[3] in (0, 2, 573)
            and _opening_outbound_text(reply[4]) == _normalize_outbound_text(turn[1])
            and f"{cid}:{body[0]}" == row["text_id"]
            and _opening_outbound_text(body[4]) == _normalize_outbound_text(_first_opening_text(opening)))


def _resume_opening_cards(store: Store, cfg: dict, account: str) -> None:
    global _last_reply_at
    if not _brain or getattr(_brain, "reply_provider", "") != "agent":
        return
    rows = rlog.pending_opening_cards(time.time())
    if not rows or not desktop_send_ready("health")[0]:
        return
    opening = _brain.opening()
    if opening.get("pending") or opening.get("blocked") or not opening.get("version"):
        return
    source = _reply_source_identity()
    ready_snapshot = None
    for row in rows:
        cid, seq, version = row["conv_id"], row["seq"], row["version"]
        peer = _recipient_other(account, cid)
        item = next((i for i in opening.get("items", ()) if i.get("seq") == seq and i.get("kind") == "location"), None)
        card = _location_value(item.get("location")) if item else None
        hold_reason = ""
        delayed = row["created_at"] < time.time() - RECOVERY_REPLY_MAX_AGE
        posted = None
        if not peer:
            hold_reason = "企微登录账号已变化"
        elif opening.get("version") != version or not card:
            hold_reason = "岗位位置卡配置已变化"
        elif delayed:
            posted = _delayed_card_anchor(store, account, row, opening)
            if not posted:
                hold_reason = "超过位置卡恢复时限"
        if row["state"] == "unknown":
            if hold_reason:
                rlog.reconcile_opening_card(cid, seq, version, "held", hold_reason, text_id=row["text_id"])
                continue
            if not _opening_account_matches(store, account):
                return
            try:
                refresh_store(store)
                # The old ledger did not record when the card attempt started.
                # A later card may belong to an interview, not the welcome.
                outbound = _location_outbound(
                    store, cid, row["text_id"], seconds_after_text=OPENING_RESTART_CARD_EVIDENCE_SECONDS)
            except (OSError, RuntimeError, sqlite3.Error):
                outbound = None
            if not _opening_account_matches(store, account):
                return
            # Restart reconciliation uses the same historical format as ready cards.
            matches = _opening_card_matches(cid, card, outbound or {}, historical=True)
            if len(matches) == 1:
                detail = "从企微出站补核到该位置卡"
                if rlog.confirm_reconciled_opening_card(cid, seq, version, row["text_id"], matches[0], detail,
                                                        expected_state="unknown"):
                    _report_opening_card(cid, seq, "sent", detail, matches[0])
                    continue
            rlog.reconcile_opening_card(cid, seq, version, "unknown", row["error"], text_id=row["text_id"])
            continue
        if hold_reason:
            rlog.defer_opening_card(cid, seq, version, hold=True, detail=hold_reason)
            continue
        if not _opening_account_matches(store, account):
            return
        # An already delivered card does not need the recipient's UI search term.
        if row["text_id"]:
            if ready_snapshot is None:
                try:
                    refresh_store(store)
                    ready_snapshot = True
                except (OSError, RuntimeError, sqlite3.Error):
                    ready_snapshot = False
            try:
                outbound = _location_outbound(store, cid, row["text_id"]) if ready_snapshot else None
            except (OSError, RuntimeError, sqlite3.Error):
                outbound = None
            if not _opening_account_matches(store, account):
                return
            matches = _opening_card_matches(cid, card, outbound or {}, historical=True)
            if len(matches) == 1:
                detail = "从企微出站补核到该位置卡"
                if rlog.confirm_reconciled_opening_card(cid, seq, version, row["text_id"], matches[0], detail,
                                                        expected_state="ready"):
                    _report_opening_card(cid, seq, "sent", detail, matches[0])
                continue
            if matches:
                rlog.defer_opening_card(cid, seq, version, hold=False, detail="目标会话已有多条匹配位置卡，需核对落点")
                continue
        gap_current = None
        if row["trigger_id"].startswith("opening:gap:"):
            gap_current = lambda: _intake_card_current(store, account, row, opening)
            if not gap_current():
                rlog.defer_opening_card(cid, seq, version, hold=False, detail="等待补发开场的原私聊和最新出站核对")
                continue
        binding = remote_cfg.recipient_bindings(account).get(cid) if _recipient_binding_enabled else None
        name = _resolve_recipient(store, cid, binding)[0] if binding else _recipient_term_for_send(store, cid)
        search = _recipient_search_term(store, peer, name, preserve=bool(binding))
        if not _recipient_binding_enabled and row["text_id"] and _first_opening_text(opening):
            candidate, hint, _ = _recipient_search_choice(store, cid, allow_cursor_hint=True)
            if delayed or (hint and _search_needs_cursor(store, account, peer, hint)):
                posted = _posted_opening(store, account, cid, row["text_id"], _first_opening_text(opening))
                if posted and hint:
                    name, search = candidate, hint
                elif delayed or not search:
                    rlog.defer_opening_card(cid, seq, version, hold=False, detail="等待独有的招聘正文出站记录")
                    continue
        if not search and not binding and name:
            _, search, _ = _recipient_search_choice(store, cid, allow_cursor_hint=True)
        if (not match_target({"conv_id": cid, "conv_name": name}, cfg["target"])
                or not search or _picker_search_held(account, cid, search) or _misrouted_search_held(account, cid, search)):
            rlog.defer_opening_card(cid, seq, version, hold=False, detail="等待可核对的联系人")
            continue
        if _sequence_block_reason(cid, cfg, source, store, name):
            rlog.defer_opening_card(cid, seq, version, hold=False, detail="等待当前会话允许自动发送")
            continue
        permission = _brain.opening_card_permission(cid, version, seq)
        if permission != "allow":
            rlog.defer_opening_card(cid, seq, version, hold=permission == "hold", detail="服务端未批准该位置卡续发")
            continue
        if _location_outbound(store, cid, row["text_id"]) is None:
            rlog.defer_opening_card(cid, seq, version, hold=False, detail="等待原招聘文字回读")
            continue
        wait = float(cfg.get("cooldown", 0)) - (time.time() - _last_reply_at)
        if wait > 0:
            return
        _last_reply_at = time.time()
        options = {"posted_opening": posted} if posted else {}
        opened, detail, _ = _send_text(store, name, cid, "", route="opening_card_recovery", log_fn=log,
                                      open_only=True, recovery_term=name,
                                      authorize=lambda: _opening_account_matches(store, account), **options)
        if opened != "ready":
            rlog.defer_opening_card(cid, seq, version, hold=False, detail=detail)
            continue

        _attempt_opening_card(store, cid, seq, version, row["text_id"], card,
                              *_opening_card_guard(store, cid, account, source, version, seq, posted=posted,
                                                   gap_current=gap_current))
        return


def _send_flow_part(store: Store, name: str, cid: str, part: dict, log_fn, *,
                    node_key: str, part_index: int, **send_options) -> tuple[str, str]:
    """Send one flow part through the existing guarded core sender."""
    kind = str(part.get("kind") or "text")
    body = str(part.get("body") or "").strip()
    media = str(part.get("media_name") or "").strip()
    if kind == "favorite_location":
        if not body:
            return "failed", "地点缺少有效地址或坐标，导航消息未发送"
    if kind in ("text", "favorite_location") and body:
        status, detail, _ = _send_text(store, name, cid, body, route="node", log_fn=log_fn,
                                       node_key=node_key, part=part_index + 1, **send_options)
        return status, detail
    if kind in ("image", "video") and media:
        # paste_media() deliberately assumes the guarded text sender has already
        # opened and verified the target conversation. A media-only node cannot
        # establish that target safely, so hold it for an operator instead of
        # risking a paste into whichever chat currently has focus.
        if not part.get("target_verified"):
            return "failed", "媒体节点前必须在本轮先发送已验证落点的文本消息，待人工核对"
        return _send_agent_media(store, cid, media, kind, log_fn, route="node")
    return "failed", "流程节点内容为空"


def _run_queued_flow(store, cfg, cid, name, flow, mid, *, prepare=None, **kwargs):
    if not rlog.queue_claim_flow(cid, mid):
        return "queue-paused"
    try:
        if prepare is not None:
            prepare()
        return _run_flow(store, cfg, cid, name, flow, **kwargs)
    finally:
        rlog.queue_generated(cid)


def _run_flow(store: Store, cfg: dict, cid: str, name: str, flow: dict, *, node_key: str, step_index: int = 0,
              hint: str = "", first_dispatch_guard=None, initial_entry: bool = False) -> str:
    """Run from a node until the next await gate; no chat call is made here."""
    global _last_reply_at, _last_error, _consecutive_send_failures
    state = _flow_store()
    current = _flow_node(flow, node_key)
    if current is None:
        state.set_phase(cid, "held", error="流程节点不存在，待人工核对")
        return "held"
    flow_trace_id = ""
    if _brain is not None and not cfg.get("dry_run"):
        flow_trace_id = _brain.start_trace(
            position_id=int(flow.get("position_id") or 0),
            session_key=cid,
            request_text=hint or "流程节点执行",
            flow_version=int(flow.get("version") or 0),
            stage=f"Agent 流程节点：{str(current.get('title') or node_key)}",
            node_key=node_key,
        )
    state.set_phase(cid, "running", error=_RECOVERED_FLOW_FIRST_DISPATCH if first_dispatch_guard else "")
    verified_target = False
    source = _reply_source_identity()
    visited = set()
    backoff = 1 + min(_consecutive_send_failures, 3)
    wait = float(cfg.get("cooldown", 8)) * backoff - (time.time() - _last_reply_at)
    if wait > 0:
        time.sleep(wait)
    while current:
        key = str(current.get("node_key"))
        if key in visited:
            state.set_phase(cid, "held", error="流程快照存在循环")
            return "held"
        visited.add(key)
        if current.get("status", "enabled") == "disabled":
            state.set_step(cid, key, 0)
            # Disabled nodes keep their connections for editing, but their
            # content and timeout/keyword conditions are not executed. Follow
            # the normal continuation, or the any-reply fallback of a wait
            # node, using this conversation's immutable flow snapshot.
            nxt = _flow_next(flow, key, "default") or _flow_next(flow, key, "reply", "")
            log(f"[流程] 跳过停用节点 {key}", scope="flow")
            if nxt is None:
                state.set_phase(cid, "expired")
                return "expired"
            current, step_index = nxt, 0
            continue
        state.set_step(cid, key, int(step_index))
        state.update(cid, wait_minutes=max(1, int(current.get("wait_minutes") or 15)))
        parts = current.get("parts") or []
        idx = int(step_index)
        while idx < len(parts):
            reason = _sequence_block_reason(cid, cfg, source, store, name)
            if reason:
                unstarted_opening = (initial_entry and key == node_key and idx == 0
                                     and reason == _RECIPIENT_BLOCKED and not state.outbox(cid))
                state.set_phase(cid, "held", error=_UNSTARTED_OPENING_RECIPIENT_BLOCKED if unstarted_opening else reason)
                if reason == _RECIPIENT_BLOCKED and desktop_send_ready("health")[0]:
                    return "recipient-held"
                return "held"
            part = parts[idx] if isinstance(parts[idx], dict) else {}
            if part.get("kind") == "favorite_location" and not part.get("body"):
                # A flow started by the previous client can still have a native
                # card snapshot. Continue using the same location as a link.
                point = _location_value(part.get("location"))
                if point:
                    part = {**part, "body": _location_navigation_text(point)}
            if not state.claim_step(cid, key, idx, body=str(part.get("body") or ""), media_name=str(part.get("media_name") or "")):
                prior = next((row for row in state.outbox(cid, key) if row["part_index"] == idx), {})
                if prior.get("status") != "sent":
                    state.set_phase(cid, "held", error="当前条目未确认送达，不自动跳过或重发")
                    return "held"
                idx += 1
                state.set_step(cid, key, idx)
                continue
            send_evidence = {}
            try:
                if part.get("kind") == "favorite_location":
                    delay = part.get("delay_before_ms", 0)
                    if isinstance(delay, bool) or not isinstance(delay, (int, float)) or not 0 <= delay <= 60_000:
                        raise ValueError("地点等待时间无效")
                    if delay:
                        time.sleep(delay / 1000)
                if part.get("kind") in ("image", "video"):
                    ok, detail = media_fetch.ensure_media(str(part.get("media_name") or ""),
                        "视频" if part.get("kind") == "video" else "图片",
                        base_url=str(cfg.get("bridge_server") or ""), token=str(cfg.get("bridge_token") or ""), log=log)
                    if not ok:
                        raise ValueError(f"媒体预取失败：{detail}")
                reason = (_sequence_block_reason(cid, cfg, source, store, name)
                          if part.get("kind") in ("image", "video", "favorite_location") else "")
                if reason:
                    status, detail = "failed", reason
                else:
                    _last_reply_at = time.time()
                    send_options = {"recovery_dispatch": True, "evidence": send_evidence,
                                    "dispatch_guard": first_dispatch_guard if not verified_target else None
                                    } if first_dispatch_guard else {}
                    status, detail = _send_flow_part(store, name, cid, {**part, "target_verified": verified_target},
                                                   lambda msg: log(f"    [流程] {msg}"),
                                                    node_key=key, part_index=idx, **send_options)
            except Exception as exc:  # a crash after Enter has an unknown result
                status, detail = "unknown", f"{type(exc).__name__}: {exc}"
            blocked = status == "blocked"
            if blocked:
                status = "failed"  # The outbox keeps the blocked step for operator review.
            state.mark_outbox(cid, key, idx, status, detail if status != "sent" else "")
            if _brain is not None and flow_trace_id:
                _brain.log_delivery(flow_trace_id, status if status in ("sent", "failed", "unknown") else "unknown",
                                    session_key=cid, node_key=key, detail=detail)
            if status != "sent":
                state.set_phase(cid, "held", error=detail)
                _last_error = detail[:200]
                if not blocked and not _is_target_miss(detail):
                    _consecutive_send_failures += 1
                log(f"[流程] {name} 暂停：{detail}", level="warning", scope="flow")
                if send_evidence.get("deferred") == "round_changed":
                    return "recovery-veto"
                if blocked and detail in (_RECIPIENT_BLOCKED, _RECIPIENT_ALIAS_MISSING) and desktop_send_ready("health")[0]:
                    return "recipient-held"
                return "held"
            if part.get("kind", "text") in ("text", "favorite_location"):
                if not verified_target and first_dispatch_guard:
                    state.update(cid, last_error="")
                verified_target = True
            _last_error, _consecutive_send_failures = "", 0
            idx += 1
            state.set_step(cid, key, idx)
            # Also keep the configured delay between two adjacent nodes.
            time.sleep(max(0.0, float(part.get("delay_ms", current.get("delay_ms", 2000))) / 1000.0))
        if current.get("node_type") == "followup":
            state.mark_followup_sent(cid)
            return "followup_sent"
        if bool(current.get("await_reply")):
            state.set_phase(cid, "awaiting", await_since=time.time())
            return "awaiting"
        nxt = _flow_next(flow, key, "reply" if current.get("node_type") == "branch" else "default", hint)
        if nxt is None and current.get("node_type") == "branch":
            nxt = _flow_next(flow, key, "default")
        if nxt is None:
            state.set_phase(cid, "expired")
            return "expired"
        current, step_index = nxt, 0
    state.set_phase(cid, "expired")
    return "expired"


def _flow_summary(cid: str) -> list[str]:
    rows = _flow_store().outbox(cid)
    return [str(row.get("body") or row.get("media_name") or "").strip() for row in rows if row.get("status") == "sent" and (row.get("body") or row.get("media_name"))]


def _flow_recovery_expired(row: dict, now: float) -> bool:
    stamp = _to_ts(row.get("last_inbound_at")) or _to_ts(row.get("await_since"))
    return bool(stamp and stamp < now - RECOVERY_REPLY_MAX_AGE)


def _flow_tick(store: Store, cfg: dict, wecom_state: str) -> None:
    """Run at most one due follow-up per minute, then close stale follow-ups."""
    global _last_flow_followup_at
    if cfg.get("dry_run"):
        return
    now = time.time()
    state = _flow_store()
    for row in state.stale_followups(now):
        state.set_phase(str(row["session_key"]), "expired", error="复聊后未回复")
    state.daily_snapshot(now)
    if wecom_state != "online" or _brain is None or _consecutive_send_failures:
        return
    if not desktop_send_ready("health")[0]:
        return
    try:
        flow = _load_flow()
    except FlowConfigUnavailable:
        return
    # Recovery must not require a fresh customer message to finish an interrupted
    # node. Only rows whose local outbox was reconciled can reach running here.
    for row in state.list(limit=10000):
        cid, name = str(row["session_key"]), str(row.get("conv_name") or "")
        if row["phase"] != "running" or cid in remote_cfg.takeover_sessions() or cid in remote_cfg.abandoned_sessions() or rlog.queue_contact_blocked(cid):
            continue
        if row.get("last_error") == _RECOVERED_FLOW_FIRST_DISPATCH:
            state.set_phase(cid, "held", error=_RECOVERED_FLOW_FIRST_DISPATCH)
            continue
        if _conv_kind(cid) != "single" or not name or name == cid or is_system_conv(cid, name):
            state.set_phase(cid, "held", error="流程续发缺少可核对的私聊")
            continue
        if cfg.get("_reply_mode_enabled") and _flow_recovery_expired(row, now):
            state.set_phase(cid, "held", error="流程已超过自动恢复时限，请人工核对")
            continue
        saved = _flow_for_row(row, None)
        if saved is None:
            state.set_phase(cid, "held", error="流程续发缺少快照")
            continue
        if _flow_search_held(store, cid):
            continue
        _run_flow(store, cfg, cid, name, saved, node_key=str(row["node_key"]), step_index=int(row["step_index"]))
        return
    if now - _last_flow_followup_at < 60:
        return
    # Windows may be configured for UTC; business quiet hours are always UTC+8.
    china_hour = (datetime.fromtimestamp(now, timezone.utc).hour + 8) % 24
    if china_hour >= 21 or china_hour < 9:
        return
    for row in state.due_followups(now):
        cid = str(row["session_key"])
        name = str(row.get("conv_name") or "")
        if cid in remote_cfg.takeover_sessions() or cid in remote_cfg.abandoned_sessions() or rlog.queue_contact_blocked(cid):
            continue
        if _conv_kind(cid) != "single" or not name or name == cid or is_system_conv(cid, name):
            state.set_phase(cid, "held", error="复聊目标没有可核对的私聊")
            continue
        row_flow = _flow_for_row(row, flow)
        if row_flow is None:
            state.set_phase(cid, "held", error="流程快照与当前回复来源不一致或不存在")
            continue
        current = _flow_node(row_flow, str(row.get("node_key") or ""))
        if current and current.get("recontact_stage"):
            continue
        if cfg.get("_reply_mode_enabled") and _flow_recovery_expired(row, now):
            state.set_phase(cid, "held", error="复聊已超过自动恢复时限，请人工核对")
            continue
        nxt = _flow_next(row_flow, str(row.get("node_key") or ""), "timeout")
        if current is None or nxt is None:
            state.set_phase(str(row["session_key"]), "expired", error="没有可用的复聊节点")
            continue
        if _flow_search_held(store, cid):
            continue
        if not state.claim_device_followup(now):
            break
        if not state.claim_followup(cid):
            continue
        _last_flow_followup_at = now  # failed attempts also consume the minute
        result = _run_flow(store, cfg, cid, name, row_flow, node_key=str(nxt.get("node_key")), step_index=0)
        log(f"[流程] {cid} 复聊结果：{result}", scope="flow")
        break


def _reply_desktop_active() -> bool:
    if sys.platform != "win32":
        return True
    session = wt.DWORD()
    kernel = ctypes.WinDLL("kernel32")
    if not kernel.ProcessIdToSessionId(os.getpid(), ctypes.byref(session)) or not session.value:
        return False
    wts = ctypes.WinDLL("wtsapi32")
    buffer = ctypes.c_void_p()
    size = wt.DWORD()
    wts.WTSQuerySessionInformationW.argtypes = (
        wt.HANDLE, wt.DWORD, ctypes.c_int, ctypes.POINTER(ctypes.c_void_p), ctypes.POINTER(wt.DWORD)
    )
    wts.WTSFreeMemory.argtypes = (ctypes.c_void_p,)
    if not wts.WTSQuerySessionInformationW(None, session.value, 8, ctypes.byref(buffer), ctypes.byref(size)):
        return False
    try:
        if size.value < ctypes.sizeof(ctypes.c_int) or ctypes.cast(buffer, ctypes.POINTER(ctypes.c_int))[0] != 0:
            return False
    finally:
        wts.WTSFreeMemory(buffer)
    user32 = ctypes.WinDLL("user32", use_last_error=True)
    user32.OpenInputDesktop.argtypes = (wt.DWORD, wt.BOOL, wt.DWORD)
    user32.OpenInputDesktop.restype = wt.HANDLE
    user32.CloseDesktop.argtypes = (wt.HANDLE,)
    user32.GetUserObjectInformationW.argtypes = (wt.HANDLE, ctypes.c_int, wt.LPVOID, wt.DWORD, ctypes.POINTER(wt.DWORD))
    desktop = user32.OpenInputDesktop(0, False, 0x0001)
    if not desktop:
        return False
    try:
        name = ctypes.create_unicode_buffer(64)
        length = wt.DWORD()
        return bool(user32.GetUserObjectInformationW(desktop, 2, name, ctypes.sizeof(name), ctypes.byref(length))
                    and name.value.casefold() == "default")
    finally:
        user32.CloseDesktop(desktop)


def _check_reply_mode(wecom_state: str, reporter=None) -> bool:
    if _brain is None or not hasattr(_brain, "sync_reply_mode"):
        return True
    bridge = reporter.bridge if reporter is not None else None
    receipts_ready = True
    if bridge is not None and bridge.enabled:
        try:
            receipts_ready = flush_manual_receipts(bridge)
        except Exception:  # A pending receipt remains in its durable journal.
            receipts_ready = False
    desktop = _reply_desktop_active()
    ready = _brain.sync_reply_mode(wecom_state == "online", can_prepare=receipts_ready, desktop=desktop)
    picker = desktop and wecom_state == "online" and _reply_send_window_reason() == "recipient_picker_open"
    status = {**_brain.reply_mode_status, "pid": os.getpid(), "ready": ready, "local_at": time.time(),
              "send_issue": "recipient_picker_open" if picker else ""}
    try:
        target = CLIENT_STATE_PATH.with_name("reply-mode-state.json")
        temporary = target.with_suffix(".tmp")
        temporary.write_text(json.dumps(status, ensure_ascii=False), encoding="utf-8")
        os.replace(temporary, target)
    except OSError:
        pass
    return ready


def _flow_report(cfg: dict) -> None:
    if _brain is None or not hasattr(_brain, "report_state") or _flow_state is None:
        return
    try:
        def iso(value):
            return datetime.fromtimestamp(float(value), timezone.utc).isoformat().replace("+00:00", "Z") if value else None
        rows = _flow_state.list(resolve_device_code(cfg))
        _brain.report_state([{
            "session_key": row.get("session_key"), "position_id": row.get("position_id", 0),
            "flow_version": row.get("flow_version", 0), "node_key": row.get("node_key", ""),
            "step_index": row.get("step_index", 0), "phase": row.get("phase", "idle"),
            "await_since": iso(row.get("await_since")), "followup_sent_at": iso(row.get("followup_sent_at")),
            "followup_round": row.get("followup_round", 0), "revision": row.get("revision", 1),
            "snapshot": json.loads(row.get("snapshot_json") or "{}"), "conv_name": row.get("conv_name", ""),
            "wait_minutes": row.get("wait_minutes", 15), "last_inbound_at": row.get("last_inbound_at", 0),
            "recontact_inbound_id": str(row.get("last_inbound_id") or ""),
            "last_error": row.get("last_error", ""),
        } for row in rows])
    except Exception as exc:  # noqa: BLE001
        log(f"[流程状态] 本地汇总失败：{exc}", level="warning")


def _flow_reconcile(cfg: dict) -> None:
    state = _flow_store()
    if _brain is not None and hasattr(_brain, "states"):
        rows = _brain.states()
        if rows is not None:
            state.restore_mirror(rows, resolve_device_code(cfg))
    state.reconcile(time.time())
    state.daily_snapshot()


def build_brain(cfg: dict, log_fn=print):
    """按 cfg["brain"] 构造回复来源。只有 mode=agent 一种：直连 4222 的受控编排。

    鉴权用的是 bridge_token（与心跳同一份设备令牌），接口在 4222：
    GET /api/v1/agent/opening、POST /api/v1/agent/chat。旧的 kb/flow 模式已废弃。
    """
    bcfg = cfg.get("brain") or {}
    mode = str(bcfg.get("mode") or "agent")
    if mode != "agent":
        log_fn(f"回复来源：固定文本（brain.mode={bcfg.get('mode')!r}，只有 agent 一种有效模式）")
        return None
    base = (cfg.get("bridge_server") or "").strip()
    token = (cfg.get("bridge_token") or "").strip()
    code = resolve_device_code(cfg)
    if not base or not token:
        log_fn(
            "回复来源：固定文本（config.json 缺 bridge_server / bridge_token，"
            "agent 模式要用设备令牌调 4222）"
        )
        return None
    import brain as brain_mod

    instance = brain_mod.Brain(
        base,
        code,
        token,
        timeout=float(bcfg.get("timeout") or 45),
    )
    log_fn(f"回复来源：Agent 会话 {base}（device_code={code or '未配置'}，失败暂停待人工）")
    return instance


def _load_greeted() -> set[str]:
    """读本地「已打过首句」的会话集合。文件不存在/损坏都当成空集合。"""
    try:
        data = json.loads(GREET_STATE.read_text(encoding="utf-8"))
        return {str(x) for x in (data.get("sessions") or []) if str(x).strip()}
    except (OSError, ValueError):
        return set()


def _save_greeted(seen: set[str]) -> None:
    """原子写回（.part → rename），写失败只记日志——首句状态丢了顶多重复打招呼。"""
    try:
        tmp = GREET_STATE.with_name(GREET_STATE.name + ".part")
        items = sorted(seen)[-GREET_STATE_LIMIT:]
        tmp.write_text(json.dumps({"sessions": items}, ensure_ascii=False), encoding="utf-8")
        os.replace(tmp, GREET_STATE)
    except OSError as exc:
        log(f"[首句] 写 {GREET_STATE.name} 失败（忽略）：{exc}")


def _is_first_contact(cid: str, seen: set[str]) -> bool:
    """该会话是否第一次出现。

    判定依据（按可靠性排序）：
    1. `.greeted.json` 里已有 → 不是首次（跨重启有效）；
    2. `reply_log` 里已有**开场白**发送成功记录 → 不是首次。

    2026-11-24 修正：第 2 条原来用「有任何 sent 记录」，本意是兼容"升级前
    就在聊"的老会话。但换账号后那批客户只被 Agent 回了几句话、从没收到过
    岗位信息开场白，也被一并算成"打过招呼"，开场白永远不发（全库 scene='开场'
    只有 1 条）。现在只认真正发过开场白，客户下次来消息会补上开场清单。
    """
    if cid in seen:
        return False
    try:
        if rlog.opening_sent(cid):
            seen.add(cid)
            _save_greeted(seen)
            return False
    except Exception:  # noqa: BLE001 查库失败就当首次，最坏是多打一次招呼
        pass
    return True


# 位置卡与上一条消息之间强制的最小间隔（秒）。
# 2026-12-03 实测：开场「文本 → 位置卡」间隔 0 秒时，10:41「清晨」、14:30「动摇」
# 两次刚按完回车企微就被踢回登录页；14:30 那张卡压根没进库，客户只看到招聘信息。
# 这段属于编排层等待（何时发），不改 location_card 的发送动作，也不进动作层补丁。
_LOCATION_MIN_GAP = 3.0


def _opening_card_due(now: float, delay: float, cooldown: float) -> float:
    """位置卡续发时间：配置间隔、会话冷却、最小间隔三者取最大。

    2026-12-03 实测：开场「文本 → 位置卡」间隔 0 秒（页面显示「间隔 0 秒继续」）时，
    10:41「清晨」、14:30「动摇」两次刚按完回车企微就被踢回登录页，14:30 那张卡
    压根没进本地库，客户只看到招聘信息。位置卡不允许紧跟文字发。
    """
    return float(now) + max(0.0, float(delay), float(cooldown), _LOCATION_MIN_GAP)


def _opening_recovery_term_safe(term: str) -> bool:
    return len(term) > 1 and (not term.isascii() or len(term) > 2)


def _reader_can_reconcile_opening(store: Store, account: str, cid: str) -> bool:
    return bool(_recipient_other(account, cid) and _opening_account_matches(store, account))


def _opening_history(store: Store, account: str, cid: str, *, since: float = 0):
    if not _recipient_other(account, cid):
        return None
    try:
        conn = store._conn("message.db")
        if conn is None:
            return None
        with closing(conn):
            return conn.execute(
                """SELECT message_id,send_time,content_type,content FROM message_table
                   WHERE conversation_id=? AND CAST(sender_id AS TEXT)=? AND send_time>=? AND content_type<>1011
                   ORDER BY send_time DESC,message_id DESC LIMIT 500""", (cid, account, since)).fetchall()
    except (OSError, sqlite3.Error):
        return None


def _opening_text_match(history, expected: str, *, until: float | None = None):
    wanted = _normalize_outbound_text(expected)
    if not wanted:
        return []
    return [(str(mid), stamp) for mid, stamp, kind, content in history
            if (until is None or stamp <= until) and kind in (0, 2, 573)
            and _opening_outbound_text(content) == wanted]


def _opening_card_entries(opening: dict, index: int, cooldown: float,
                          *, history=None, cid="", allow_missing=True) -> list[tuple]:
    version = opening.get("version")
    if not version:
        return []
    items = opening["items"]
    entries = []
    due = _opening_card_due(time.time(), float(items[index].get("delay_ms", 2000)) / 1000, cooldown)
    for item in items[index + 1:]:
        if item["kind"] != "location":
            break
        card = _location_value(item.get("location"))
        if not card:
            continue
        matches = [f"{cid}:{mid}" for mid, _, kind, content in (history or ())
                   if kind in (6, 48) and _matching_historical_location(content, card)]
        card_id = matches[0] if len(matches) == 1 else ""
        if not matches and not allow_missing:
            continue
        state = "sent" if card_id else "held" if matches else "ready"
        entries.append((int(item["seq"]), version, due, state, card_id))
    return entries


def _record_historical_opening(cid: str, greeted: set[str], opening: dict, history, match: tuple,
                               trigger_id: str, cooldown: float, *, attempt=False, reply_id="",
                               card_max_age=RECOVERY_REPLY_MAX_AGE) -> bool:
    mid, stamp = match
    text_id = f"{cid}:{mid}"
    item = opening["items"][0]
    prior = _opening_text_match(history, item["content"], until=stamp)
    oldest = min((timestamp, int(message_id)) for message_id, timestamp in (prior or [match]))
    after_opening = [row for row in history if (row[1], int(row[0])) > oldest]
    cards = _opening_card_entries(opening, 0, cooldown, history=after_opening, cid=cid,
                                  allow_missing=time.time() - stamp <= card_max_age and len(history) < 500)
    if not rlog.record_opening_evidence(cid, text_id, trigger_id, int(item["seq"]), item["content"], cards,
                                        resolve_attempt=attempt, reply_id=reply_id):
        return False
    greeted.add(cid)
    _save_greeted(greeted)
    trace = _brain.log_receipt(cid, int(item["seq"]), "text", "sent")
    _brain.log_delivery(trace, "sent", session_key=cid, detail="企微历史出站已对账", message_id=text_id)
    return True


def _first_opening_text(opening):
    if isinstance(opening, dict) and opening.get("ok") and opening.get("items"):
        first = opening["items"][0]
        if first.get("kind") == "text":
            return str(first.get("content") or "")
    return ""


def _reconcile_unconfirmed_openings(store: Store, cfg: dict, account: str, greeted: set[str]) -> None:
    if not _brain or getattr(_brain, "reply_provider", "") != "agent":
        return
    attempts = rlog.unconfirmed_opening_attempts()
    if not attempts or not _opening_account_matches(store, account):
        return
    opening = _brain.opening()
    expected = _first_opening_text(opening)
    if not expected:
        return
    try:
        refresh_store(store)
    except (OSError, RuntimeError, sqlite3.Error):
        return
    if not _opening_account_matches(store, account):
        return
    for attempt in attempts:
        cid, finished = attempt["conv_id"], float(attempt["replied_at"] or 0)
        if not finished or _normalize_outbound_text(attempt["reply_text"]) != _normalize_outbound_text(expected):
            continue
        if attempt["message_id"].startswith("opening:gap:"):
            # A reservation precedes desktop input. Only reconcile its own
            # template version, in the original dispatch window.
            if (not _body_and_location(opening)
                    or attempt["message_id"].rsplit(":", 1)[0] != f"opening:gap:{opening['version']}"):
                continue
            since, until = math.floor(attempt["created_at"]), attempt["created_at"] + 90
        else:
            since, until = finished - 15, finished + 2
        history = _opening_history(store, account, cid, since=since)
        matches = _opening_text_match(history or [], expected, until=until)
        if len(matches) != 1 or len(history) >= 500:
            continue
        # Include the earlier card when this attempt was itself a duplicate.
        # An unreadable history cannot prove the customer is missing a card.
        full_history = _opening_history(store, account, cid)
        if full_history is None:
            continue
        question = rlog.opening_held_question(cid)
        reply_id = ""
        if (question and cid not in remote_cfg.takeover_sessions() and cid not in remote_cfg.abandoned_sessions()
                and 0 <= time.time() - float(question["msg_time"] or 0) <= RECOVERY_REPLY_MAX_AGE):
            msg_id = str(question["message_id"])
            if msg_id.isdigit() and (int(question["msg_time"]), int(msg_id)) > (full_history[0][1], full_history[0][0]):
                reply_id = msg_id
        _record_historical_opening(cid, greeted, opening, full_history, matches[0], attempt["message_id"],
                                   float(cfg["cooldown"]), attempt=True, reply_id=reply_id)


def _settle_confirmed_opening_greetings(account):
    """Retire only a blocked greeting covered by both receipts, including after restart."""
    with rlog._welcome_conn() as db:
        rows = db.execute("""SELECT c.conv_id,c.trigger_id,l.msg_time FROM opening_cards c
            JOIN reply_log l ON l.conv_id=c.conv_id AND l.message_id=c.trigger_id
            JOIN reply_log body ON body.conv_id=c.conv_id AND body.message_id='opening:1:'||c.text_id
            WHERE c.state='sent' AND c.seq=2 AND c.created_at>=? AND c.message_id<>c.text_id
              AND instr(c.message_id,c.conv_id||':')=1 AND instr(c.text_id,c.conv_id||':')=1
              AND body.status='sent' AND body.last_step='sent-confirmed' AND body.scene='开场'
              AND l.status='held' AND l.last_step='recipient-blocked' AND l.attempts=0 AND l.scene='开场'
              AND l.in_text IN ('你好','您好','我已经添加了你，现在我们可以开始聊天了。')
              AND l.msg_time<=c.created_at""", (time.time() - VERIFIED_OPENING_CARD_MAX_AGE,)).fetchall()
        for cid, mid, stamp in rows:
            if not _recipient_other(account, cid):
                continue
            db.execute("""UPDATE reply_log SET status='skipped',last_step='skipped',error=?,replied_at=?
                WHERE conv_id=? AND status='held' AND last_step='recipient-blocked' AND scene='开场' AND attempts=0
                  AND ((message_id=? AND msg_time=? AND in_text IN ('你好','您好'))
                       OR (in_text='我已经添加了你，现在我们可以开始聊天了。' AND msg_time BETWEEN ? AND ?))""",
                ("原会话招聘正文和位置卡均已确认，等客户下一条", time.time(), cid, mid, stamp, stamp - 86400, stamp))


def _reconcile_timed_out_cards(store, account, cfg):
    """Recheck old one-hour timeouts on the idle audit, without resetting attempt counters."""
    with rlog._welcome_conn() as db:
        rows = db.execute("""SELECT * FROM opening_cards WHERE state='held' AND attempts=0
            AND error='超过位置卡恢复时限' AND message_id='' AND trigger_id<>'' AND retry_at<=?
            AND created_at>=?""", (time.time(), time.time() - VERIFIED_OPENING_CARD_MAX_AGE)).fetchall()
    if not rows:
        return
    opening = _brain.opening()
    if not _first_opening_text(opening) or opening.get("pending") or opening.get("blocked"):
        return
    for row in rows:
        if not _delayed_card_anchor(store, account, row, opening):
            continue
        cid = row["conv_id"]
        name, hint, _ = _recipient_search_choice(store, cid, allow_cursor_hint=True)
        if (not hint or not _search_needs_cursor(store, account, _recipient_other(account, cid), hint)
                or is_system_conv(cid, name) or not match_target({"conv_id": cid, "conv_name": name}, cfg["target"])):
            continue
        with rlog._welcome_conn() as db:
            db.execute("""UPDATE opening_cards SET state='ready',retry_at=?,error=''
                WHERE conv_id=? AND seq=? AND version=? AND text_id=? AND trigger_id=?
                AND state='held' AND error='超过位置卡恢复时限' AND attempts=0 AND message_id=''""",
                (time.time(), cid, row["seq"], row["version"], row["text_id"], row["trigger_id"]))


def _body_and_location(opening):
    """Only the optional invitation can follow this recoverable pair."""
    if not _first_opening_text(opening) or not opening.get("version") or opening.get("blocked") or opening.get("pending"):
        return False
    items = opening.get("items") or []
    return bool((len(items) == 2 or (len(items) == 3 and items[2].get("kind") == "text"))
                and items[1].get("kind") == "location" and _location_value(items[1].get("location")))


def _already_invited(cid, opening, history):
    """Keep the actual answer to the new question, omit only a redundant invitation."""
    if not _body_and_location(opening) or len(opening["items"]) != 3 or not history:
        return False
    invitation = str(opening["items"][2].get("content") or "")
    if "面试" not in invitation or not re.search(r"吗|[？?]", invitation):
        return False
    with rlog._welcome_conn() as db:
        previous = db.execute("""SELECT reply_text,replied_at FROM reply_log WHERE conv_id=?
            AND status='sent' AND last_step='sent-confirmed' AND scene='Agent'
            AND replied_at>=? ORDER BY replied_at DESC LIMIT 1""",
            (cid, time.time() - RECOVERY_REPLY_MAX_AGE)).fetchone()
    if not previous or "面试" not in (previous[0] or "") or not re.search(
            r"哪天|什么时候|几号|几点|方便吗|能来吗|[？?]", previous[0]):
        return False
    return any(0 <= previous[1] - _to_ts(stamp) <= 90
               for _, stamp in _opening_text_match(history, previous[0]))


def _complete_intake_opening(store, cfg, account, greeted, opening, row, history):
    """Fill a proven first-turn gap without re-running chat or the trailing invitation."""
    global _last_reply_at
    cid, mid = row["conv_id"], row["message_id"]
    peer = _recipient_other(account, cid)
    if (not peer or not mid.isdigit() or not cfg.get("_reply_mode_enabled") or cfg.get("dry_run")
            or len(history) != 2 or row["scene"] != "Agent" or row["last_step"] != "sent-confirmed"
            or row["status"] != "sent" or row["attempts"] != 1 or not row["reply_text"]
            or time.time() - _last_reply_at < float(cfg["cooldown"])):
        return False
    reply_id, stamp, kind, raw = history[0]
    reply = _normalize_outbound_text(row["reply_text"])
    confirmed = (str(reply_id), _to_ts(stamp), reply)
    if (kind not in (0, 2, 573) or len(reply) < 20 or _opening_outbound_text(raw) != reply
            or not 0 <= (row["replied_at"] or 0) - confirmed[1] <= 90):
        return False
    hint = row["dify_turn"] or _inbound_hint(dict(row))
    identity = _reply_plan_identity(cfg, hint, account)
    claim = f"opening:gap:{opening['version']}:{mid}"
    with rlog._welcome_conn() as db:
        plan = db.execute("""SELECT response_json FROM reply_plans p WHERE account_id=? AND conv_id=?
            AND message_id=? AND attempted=1 AND identity=? AND json_valid(response_json)
            AND EXISTS (SELECT 1 FROM reply_recoveries r WHERE r.conv_id=p.conv_id AND r.message_id=p.message_id
                AND r.operator=? AND r.previous_status='held' AND r.outcome='held' AND r.finished_at IS NOT NULL)
            AND NOT EXISTS (SELECT 1 FROM reply_log WHERE conv_id=p.conv_id AND message_id LIKE 'opening:gap:%')""",
            (account, cid, mid, identity, rlog._CATCHUP_OPERATOR)).fetchone()
    if not plan or not identity:
        return False
    response = json.loads(plan[0])
    if (not isinstance(response, dict) or not response.get("ok") or response.get("parts") != [reply]
            or response.get("medias") or response.get("location_card") or response.get("appointment_confirmation")):
        return False
    name, search, conflict = _recipient_search_choice(store, cid, allow_session=not _recipient_binding_enabled)
    if (conflict or not name or not search or _search_needs_cursor(store, account, peer, search)
            or not match_target({"conv_id": cid, "conv_name": name}, cfg["target"])
            or _flow_store().get(cid) or not _is_first_contact(cid, greeted)):
        return False
    try:
        if _load_flow():
            return False
    except FlowConfigUnavailable:
        return False
    source = _reply_source_identity()

    def current():
        if (rlog._queue_account != account or _reply_plan_identity(cfg, hint, account) != identity
                or _sequence_block_reason(cid, cfg, source, store, name)
                or _search_needs_cursor(store, account, peer, search)):
            return False
        messages = _delivery_history(store, account, cid, mid, row["msg_time"])
        if not messages or len(messages) != 2 or str(messages[1][0]) != confirmed[0]:
            return False
        exchange = _intake_exchange(store, account, cid, mid, confirmed_reply=confirmed)
        return bool(exchange and exchange[3] == row["msg_time"]
                    and exchange[6] == "".join((row["in_text"] or "").split()))

    if not current() or not desktop_send_ready("health")[0]:
        return False
    state = _brain.opening_state(cid)
    if not isinstance(state, dict) or not state.get("ok") or state.get("sent") is not False:
        return False
    item = opening["items"][0]
    body = item["content"]
    # Reserve the opening independently of the completed Agent turn. An
    # interrupted reservation is reconciled from WeCom, never sent twice.
    with rlog._welcome_conn() as db:
        db.execute("BEGIN IMMEDIATE")
        now = time.time()
        reserved = db.execute(f"""INSERT OR IGNORE INTO reply_log
            (conv_id,message_id,msg_time,scene,reply_text,status,last_step,created_at,replied_at,error)
            SELECT conv_id,?,0,'开场',?,'unknown','unknown',?,?,? FROM reply_log selected
            WHERE id=? AND conv_id=? AND message_id=? AND status='sent' AND last_step='sent-confirmed'
              AND NOT {rlog._RECOVERY_HAS_NEWER_MESSAGE} AND NOT {rlog._UNCERTAIN_CONVERSATION_SEND}
              AND NOT EXISTS (SELECT 1 FROM reply_log WHERE conv_id=selected.conv_id AND scene='开场' AND status='sent')
              AND NOT EXISTS (SELECT 1 FROM opening_cards WHERE conv_id=selected.conv_id)
              AND NOT EXISTS (SELECT 1 FROM welcome_deliveries WHERE conv_id=selected.conv_id AND state<>'cancelled')
              AND NOT EXISTS (SELECT 1 FROM reply_queue_overrides WHERE account_id=? AND conv_id=selected.conv_id AND paused=1)""",
            (claim, body, now, now, "开场补发预留，未回读到目标会话中唯一的新消息", row["id"], cid, mid, account)).rowcount
    if not reserved:
        return False
    _last_reply_at = time.time()
    evidence = {}
    status, detail, receipt = _send_text(
        store, name, cid, body, route="opening", part=1, message_id=mid, log_fn=log,
        confirmed_reply=confirmed, evidence=evidence, recovery_dispatch=True,
        recovery_term=name, dispatch_guard=current, capture_recipient=True)
    if status != "sent" or not receipt or not receipt.startswith(cid + ":") or not receipt[len(cid) + 1:].isdigit():
        if evidence.get("unsent"):
            rlog.mark_skipped(claim, cid, detail)
        else:
            rlog.mark_unknown(claim, cid, detail, "开场", body)
        return True
    cards = _opening_card_entries(opening, 0, float(cfg["cooldown"]))
    seq = int(item["seq"])
    if rlog.record_opening_evidence(cid, receipt, claim, seq, body, cards, resolve_attempt=True):
        greeted.add(cid)
        _save_greeted(greeted)
        trace = _brain.log_receipt(cid, seq, "text", "sent")
        _brain.log_delivery(trace, "sent", session_key=cid, detail=detail, message_id=receipt)
    return True


def _reconcile_opening_gaps(store, cfg, account, greeted):
    """Rebuild a missing card task from an exact, still-current opening in the private outbox."""
    if (not _brain or getattr(_brain, "reply_provider", "") != "agent" or rlog._queue_account != account
            or not _opening_account_matches(store, account)):
        return
    _settle_confirmed_opening_greetings(account)
    _reconcile_timed_out_cards(store, account, cfg)
    cutoff = time.time() - RECOVERY_REPLY_MAX_AGE
    with rlog._welcome_conn() as db:
        candidates = db.execute("""SELECT l.* FROM reply_log l
            WHERE (l.msg_time>=? OR (l.replied_at>=? AND l.scene='Agent' AND l.status='sent')
              OR (l.msg_time>=? AND l.status='held' AND l.scene='开场'
              AND l.last_step='recipient-blocked' AND l.attempts=0)) AND l.conv_id LIKE 'S:%'
              AND NOT EXISTS (SELECT 1 FROM opening_cards o WHERE o.conv_id=l.conv_id)
              AND NOT EXISTS (SELECT 1 FROM reply_log gap WHERE gap.conv_id=l.conv_id
                              AND gap.message_id LIKE 'opening:gap:%' AND gap.status='unknown')
              AND NOT EXISTS (SELECT 1 FROM reply_queue_overrides o WHERE o.account_id=?
                              AND o.conv_id=l.conv_id AND o.paused=1)
              AND NOT EXISTS (SELECT 1 FROM reply_log newer WHERE newer.conv_id=l.conv_id
                              AND (newer.msg_time,newer.id)>(l.msg_time,l.id))
            ORDER BY l.msg_time DESC""", (cutoff, cutoff, time.time() - 48 * 3600, account)).fetchall()
    if not candidates:
        return
    opening = _brain.opening()
    expected = _first_opening_text(opening)
    if not _body_and_location(opening):
        _opening_gap_blocked(store, "config", "opening_config")
        return
    excluded = set(remote_cfg.takeover_sessions()).union(remote_cfg.abandoned_sessions())
    for row in candidates:
        cid = row["conv_id"]
        if (cid in excluded or not _recipient_other(account, cid) or is_system_conv(cid, row["conv_name"])
                or not match_target(dict(row), cfg["target"])):
            _opening_gap_blocked(store, row["message_id"], "excluded")
            continue
        history = _opening_history(store, account, cid)
        if not history or len(history) >= 500:
            reason = "no_outbound" if history == [] else "history_incomplete"
            _opening_gap_blocked(store, row["message_id"], reason)
            continue
        matches = _opening_text_match(history, expected)
        if not matches and _complete_intake_opening(store, cfg, account, greeted, opening, row, history):
            return
        if (len(matches) != 1 or matches[0][0] != str(history[0][0])
                or not row["msg_time"] <= _to_ts(matches[0][1]) <= time.time()):
            _opening_gap_blocked(store, row["message_id"], "history_conflict" if matches else "body_mismatch")
            continue
        card_max_age = RECOVERY_REPLY_MAX_AGE
        if _to_ts(matches[0][1]) < cutoff:
            # Only a recipient-blocked, never-attempted opening can enter
            # this branch through the older inbound predicate above.
            text_id = f"{cid}:{matches[0][0]}"
            if not _posted_opening(store, account, cid, text_id, expected):
                continue
            card_max_age = VERIFIED_OPENING_CARD_MAX_AGE
        try:
            with closing(store._conn("message.db")) as db:
                latest = db.execute("""SELECT message_id FROM message_table WHERE conversation_id=?
                    AND content_type<>1011 ORDER BY send_time DESC,message_id DESC LIMIT 1""", (cid,)).fetchone()
        except (OSError, sqlite3.Error, AttributeError):
            continue
        if not latest or str(latest[0]) != matches[0][0]:
            _opening_gap_blocked(store, row["message_id"], "newer_message")
            continue
        if not _opening_account_matches(store, account):
            return
        _record_historical_opening(cid, greeted, opening, history, matches[0], row["message_id"],
                                   float(cfg["cooldown"]), card_max_age=card_max_age)


def _opening_needed(cid: str, greeted: set[str]) -> bool:
    """这一轮要不要发开场。

    开场白是「每个用户一次」的参数：本地 `.greeted.json` + reply_log 只是缓存，
    真正权威的是服务端的 `opening_sent_at`。客户端重装/换机器/账本被清时，
    只有服务端这份标记能拦住给老客户重发开场广告（11-29 实测重发 3 个老会话）。

    服务端不可达时退回本地判据：宁可少发一次，也不能因为一次网络抖动
    把老客户当成新客户再发一遍广告。
    """
    if not _is_first_contact(cid, greeted):
        return False
    state: object = {}
    if _brain is not None:
        try:
            state = _brain.opening_state(cid)
        except Exception as exc:  # noqa: BLE001 查询失败按本地判据走
            state = {"ok": False, "detail": f"{type(exc).__name__}: {exc}"}
    if not isinstance(state, dict):
        # MagicMock/异常形状：不当作「已发」，走本地判据
        log("opening_state_invalid", level="warning", scope="flow", conv_id=cid,
            state_type=type(state).__name__)
        return True
    if state.get("ok") and state.get("sent"):
        greeted.add(cid)
        _save_greeted(greeted)
        log("opening_already_sent", scope="flow", conv_id=cid,
            sent_at=str(state.get("sent_at") or ""), source=str(state.get("source") or ""))
        return False
    if not state.get("ok"):
        log("opening_state_unavailable", level="warning", scope="flow", conv_id=cid,
            detail=str(state.get("detail") or "")[:120])
    return True


def _pick_newer_inbound(messages, before_ts: float, self_id: str, before_id: str = "") -> dict | None:
    """兼容旧调用点：真正的实现放在 reply_store，便于离线单测。"""
    return rlog.pick_newer_inbound(messages, before_ts, self_id, before_id)


def _reviewed_opening_ready(store: Store, account: str, cid: str, item: dict, review: dict | None) -> bool:
    """Read-only revalidation of an operator-reviewed, wholly unsent opening."""
    try:
        if not review or not 0 <= time.time() - float(review["created_at"]) < 900:
            return False
        refresh_store(store)
        if str(store.self_id() or "") != account:
            return False
        messages = list(store.messages(cid, limit=5000))
        # A truncated history cannot prove that this whole reviewed round is unsent.
        if not messages or len(messages) >= 5000:
            return False
        cutoff = float(review["cutoff"])
        found = False
        for message in messages:
            if int(message.get("type") or 0) == 1011:
                continue
            sender = str(message.get("sender_id") or "")
            stamp = float(message.get("time") or 0)
            mid = str(message.get("id") or "")
            if not sender or not stamp or not mid:
                return False
            if sender == account:
                if stamp >= cutoff:
                    return False
                continue
            if mid == str(item["message_id"]):
                found = str(message.get("text") or "")[:500] == str(item["in_text"] or "")
            elif (stamp > float(item["msg_time"]) or
                  (stamp == float(item["msg_time"]) and mid.isdigit() and str(item["message_id"]).isdigit()
                   and int(mid) > int(item["message_id"]))):
                return False
        return found
    except Exception as exc:  # Source unavailable is never permission to replay.
        log("opening_review_check_failed", level="warning", scope="queue", exception_type=type(exc).__name__)
        return False


def _conversation_had_reply(store: Store, cid: str, before_ts: float) -> bool:
    """企微会话里在「这条消息」之前是否已经有人回过话。

    补发开场的判定用（2026-11-29）：本机账本可能根本没记录（人工在企微里
    直接聊的、换过安装的），但企微库是权威的——只要这条之前已经出现过
    本账号发出的**带正文**消息，就说明这不是首次接触，开场属于补发，
    客户这句必须继续回答。加好友系统消息（type=1011）没有正文，不算。
    """
    try:
        me = str(store.self_id() or "")
        if not me:
            return False
        for m in store.messages(cid, limit=25):
            stamp = float(m.get("time") or 0)
            if not stamp or stamp >= before_ts - 60:
                continue
            if str(m.get("sender_id") or "") != me:
                continue
            # 系统消息（“你已添加了…” type=1011）不算回过话；其余类型都算。
            # type=0 是新版文本格式，store 解不出正文，但确实是我们发出去的。
            if int(m.get("type") or 0) == 1011:
                continue
            return True
    except Exception as exc:  # noqa: BLE001 查库失败按首次接触处理
        log("opening_history_scan_failed", level="warning", scope="flow",
            exception_type=type(exc).__name__)
    return False


def _prefetch_media(parts: list[str], cfg: dict) -> None:
    """发送前把 parts 里引用的素材补到本地（缺什么下什么）。

    只下载，不改 parts——发送链路仍按原样解析标记，改一行都会碰到已验证的实现。
    失败的媒体只记日志，文字部分照发。
    """
    server = (cfg.get("server") or "").strip()
    token = (cfg.get("device_token") or "").strip()
    medias: list[tuple[str, str]] = []
    for raw in parts:
        try:
            _, found = core_send.split_media_marks(raw)
        except Exception:  # noqa: BLE001
            continue
        medias.extend(found)
    if not medias:
        return
    if not server or not token:
        log("    [媒体] 未配置 server/device_token，跳过预取（只发文字）")
        return
    try:
        media_fetch.prefetch(medias, base_url=server, token=token, log=log)
    except Exception as exc:  # noqa: BLE001
        log(f"    [媒体] 预取异常（忽略，只发文字）：{type(exc).__name__}: {exc}")


def _hold_expired_replies() -> int:
    return rlog.hold_before(time.time() - RECOVERY_REPLY_MAX_AGE)


def _reply_delivery_parts(parts, card, medias, ordered_plan, *, appointment_confirmation=False):
    if medias or ordered_plan or (len(parts) < 2 and card is None):
        return []
    if any(not isinstance(body, str) or not body.strip() or core_send.split_media_marks(body)[1] for body in parts):
        return []
    point = _location_value(card)
    if card is not None and not point:
        return []
    location = {"kind": "location", "card": point} if point else None
    if location is not None and appointment_confirmation:
        location["appointment_confirmation"] = True
    return [{"kind": "text", "body": body} for body in parts] + ([location] if location else [])


def _delivery_history(store, account, cid, mid, stamp):
    peer = _recipient_other(account, cid)
    if not peer or not str(mid).isdigit() or not stamp:
        return None
    try:
        if not _opening_account_matches(store, account):
            return None
        current_signature = wal_signature(store.data_dir)
        if getattr(store, "_delivery_signature", None) != current_signature:
            refresh_store(store)
            if wal_signature(store.data_dir) != current_signature:
                return None
            store._delivery_signature = current_signature
        db = store._conn("message.db")
        if db is None:
            return None
        with closing(db):
            # A differently ordered ID has no receipt in this delivery journal.
            # Do not interpret its newer messages as an empty chat or reuse its receipts.
            reverse = f"S:{peer}_{account}" if cid == f"S:{account}_{peer}" else f"S:{account}_{peer}"
            if reverse != cid and db.execute("""SELECT 1 FROM message_table
                    WHERE conversation_id=? AND send_time>=? AND (content_type<>1011 OR content_type IS NULL)
                    LIMIT 1""", (reverse, stamp)).fetchone():
                return None
            rows = db.execute("""SELECT message_id,send_time,CAST(sender_id AS TEXT),content_type,content
                FROM message_table WHERE conversation_id=? AND (send_time,message_id)>=(?,?)
                AND content_type<>1011 ORDER BY send_time,message_id LIMIT 101""",
                (cid, stamp, int(mid))).fetchall()
        if not rows or len(rows) >= 101 or str(rows[0][0]) != str(mid) or rows[0][2] != peer:
            return None
        return rows
    except (OSError, RuntimeError, TypeError, ValueError, AttributeError, sqlite3.Error):
        return None


def _delivery_part_matches(part, kind, content):
    if part["kind"] == "location":
        return kind in (6, 48) and _matching_location(content, part["card"])
    return kind in (0, 2, 573) and _opening_outbound_text(content) == _normalize_outbound_text(part["body"])


def _exclude_confirmed_opening(rows, account, cid):
    if rows is None or len(rows) <= 1:
        return rows
    receipts = rlog.confirmed_opening_outbounds(cid)
    return rows[:1] + [row for row in rows[1:] if row[2] != account or f"{cid}:{row[0]}" not in receipts]


def _delivery_readback(store, rows, account, cid, plan, part):
    latest = rows[1:]
    receipts = set(plan["receipts"])
    unseen = [r for r in latest if r[2] == account and f"{cid}:{r[0]}" not in receipts]
    started = plan["started_at"]
    if not started or len(unseen) != 1:
        return ""
    mid, stamp, _, kind, content = unseen[0]
    if not math.floor(started) <= stamp <= started + 90 or not _delivery_part_matches(part, kind, content):
        return ""
    # A competing identical outbox record makes the attempt's destination
    # uncertain. Use the same refreshed store used for the target's history.
    try:
        db = store._conn("message.db")
        if db is None:
            return ""
        with closing(db):
            other_rows = db.execute("""SELECT content_type,content FROM message_table
                WHERE conversation_id<>? AND CAST(sender_id AS TEXT)=?
                AND send_time BETWEEN ? AND ? AND content_type IN (0,2,6,48,573) LIMIT 101""",
                (cid, account, math.floor(started), math.ceil(started + 90))).fetchall()
        if len(other_rows) >= 101 or any(_delivery_part_matches(part, kind, body) for kind, body in other_rows):
            return ""
    except (OSError, RuntimeError, ValueError, AttributeError, sqlite3.Error):
        return ""
    return f"{cid}:{mid}"


def _location_card_after_inbound(rows, account, cid, plan, now):
    """Complete the original address or interview card after a harmless follow-up."""
    if rows is None or plan["step"] != 1 or len(plan["parts"]) != 2 or len(plan["receipts"]) != 1:
        return False
    text_part, card_part = plan["parts"]
    if text_part["kind"] != "text" or card_part["kind"] != "location":
        return False
    if not card_part.get("appointment_confirmation"):
        point = _location_value(card_part.get("card"))
        if not point or not any(point[key] in text_part["body"] for key in ("name", "address")):
            return False
    out = rows[1:2]
    if not out:
        return False
    mid, sent_at, sender, kind, raw = out[0]
    if (sender != account or [f"{cid}:{mid}"] != plan["receipts"] or not 0 <= now - sent_at <= 120
            or not _delivery_part_matches(text_part, kind, raw)):
        return False
    peer = _recipient_other(account, cid)
    for _, _, who, kind, raw in rows[2:]:
        if who != peer or kind not in (0, 2, 573):
            return False
        text = unicodedata.normalize("NFKC", _opening_outbound_text(raw))
        compact = re.sub(r"[,。.!\s\ufe0e\ufe0f]", "", text)
        if re.fullmatch(r"(?:好(?:的|呀|啊)?|行(?:的|啊)?|可以(?:的|啊)?|收到|知道了|了解了|明白(?:了)?|嗯+|没问题|ok(?:ay)?|谢谢(?:你|您|提醒)?|辛苦了|👍|👌|🆗)+", compact, re.I):
            continue
        if re.fullmatch(r"(?:哦+|嗯+)[?!.。]*|[?!]+", text.strip()):
            continue
        if not card_part.get("appointment_confirmation"):
            # Asking about availability leaves the requested address intact. A booked slot
            # needs its own authorization if the candidate questions the date.
            if re.fullmatch(r"(?:今天|明天|后天)(?:可以|能)?(?:去|来|过去|过来)?面试吗[?。]?", text.strip()):
                continue
            return False
        # The candidate may ask about being turned away while the notice is being sent.
        # Match the whole question so a cancellation or date change still stops delivery.
        if re.fullmatch(r"我?(?:不会|会不会)(?:去|过来|过去|到厂)了?(?:就)?不要我(?:吧|啊|吗)?[?!.。]*", text.strip()):
            continue
        # Recognize a few complete job questions, not arbitrary sentences that
        # merely mention wages or shifts (e.g. "工资不合适我就不参加了").
        if re.fullmatch(
                r"(?:请问|想问一下)?(?:这边|这个岗位|工厂)?(?:"
                r"(?:的)?(?:工资|工价|薪资)(?:是多少|多少|怎么算|怎么发|按小时发吗|按月发吗)(?:呢|啊)?"
                r"|(?:工资|薪资)是(?:你们?(?:这边)?|劳务|中介)(?:全部)?发还是工厂(?:直接)?发(?:呢|啊)?"
                r"|(?:是)?(?:长白班|两班倒)(?:吗|呢|还是(?:长白班|两班倒))"
                r"|(?:工时|班次)(?:怎么安排|是怎么排的)(?:呢|啊)?)[?]?$", text.strip()):
            continue
        return False
    return bool(rows[2:])


def _restore_unsent_appointment(store, cfg, account):
    """Restore only unsubmitted steps of a still-current appointment."""
    with rlog._welcome_conn() as db:
        pending = db.execute("""SELECT d.*,l.msg_time,l.in_text,l.dify_turn,l.in_type
            FROM reply_deliveries d JOIN reply_log l USING(conv_id,message_id)
            WHERE d.account_id=? AND d.active=0 AND d.started_at=0
              AND ((d.step=0 AND d.retries BETWEEN 3 AND 6 AND d.receipts_json='[]')
                   OR (d.step=1 AND d.retries=3))
              AND d.created_at>=? AND l.status='unknown' AND l.last_step='partial'
              AND l.error='回复步骤超过恢复时限或发送条件已变化'""",
            (account, time.time() - APPOINTMENT_RECOVERY_MAX_AGE)).fetchall()
    for row in pending:
        plan = dict(row)
        cid, mid = plan["conv_id"], plan["message_id"]
        parts = json.loads(plan["parts_json"])
        if (len(parts) != 2 or parts[0].get("kind") != "text" or parts[1].get("kind") != "location"
                or parts[1].get("appointment_confirmation") is not True
                or cid in remote_cfg.takeover_sessions() or cid in remote_cfg.abandoned_sessions()
                or rlog.delivery_paused(account, cid, mid)
                or _reply_plan_identity(cfg, plan["dify_turn"] or _inbound_hint(plan), account) != plan["identity"]):
            continue
        history = _delivery_history(store, account, cid, mid, plan["msg_time"])
        if not history:
            continue
        if plan["step"] == 1:
            if (len(history) != 2 or history[1][2] != account
                    or json.loads(plan["receipts_json"]) != [f"{cid}:{history[1][0]}"]
                    or not _delivery_part_matches(parts[0], history[1][3], history[1][4])):
                continue
        elif (len(history) != 1 or not _inbound_search_anchor(store, account, cid)
              or not _registration_visible(store, account, cid, mid, plan["in_text"])):
            continue
        if _brain.appointment_delivery_permission(plan["trace_id"], cid) != "allow":
            continue
        with rlog._welcome_conn() as db:
            changed = db.execute("""UPDATE reply_deliveries SET active=1 WHERE account_id=? AND conv_id=?
                AND message_id=? AND active=0 AND step=? AND started_at=0 AND retries=? AND receipts_json=?""",
                (account, cid, mid, plan["step"], plan["retries"], plan["receipts_json"])).rowcount
            if changed:
                return True
    return False


def _resume_reply_deliveries(store, cfg, account, *, current_turn=None,
                             after_text: tuple[str, str, str, tuple[int, str]] | None = None):
    global _last_reply_at
    if _reply_source_identity()[0] != "agent":
        return False
    if not after_text:
        _restore_unsent_appointment(store, cfg, account)
    for plan in rlog.active_reply_deliveries(account):
        now = time.time()
        cid, mid = plan["conv_id"], plan["message_id"]
        if current_turn and current_turn != (cid, mid):
            continue
        if after_text and after_text[:2] != (cid, mid):
            continue
        hint = str(plan["dify_turn"] or _inbound_hint(plan))
        authorized = plan["identity"] == _reply_plan_identity(cfg, hint, account)
        if not plan["started_at"] and now < plan["retry_at"]:
            continue
        def current_history():
            history = _delivery_history(store, account, cid, mid, plan["msg_time"])
            return _exclude_confirmed_opening(history, account, cid) if plan.get("catchup") else history

        rows = current_history()
        index = plan["step"]
        part = plan["parts"][index]
        if after_text and (part["kind"] != "location" or not plan["receipts"]
                           or plan["receipts"][-1] != after_text[2] or _chat_header_frame() != after_text[3]):
            return False
        if rows is not None and plan["started_at"]:
            receipt = _delivery_readback(store, rows, account, cid, plan, part)
            if receipt:
                if rlog.confirm_delivery_part(account, cid, mid, index, receipt) and index + 1 == len(plan["parts"]):
                    _brain.log_delivery(plan["trace_id"], "sent", session_key=cid,
                                        detail="企微已确认全部回复步骤", message_id=receipt)
                continue
        if rows is not None and not plan["started_at"] and any(
                sender == _recipient_other(account, cid) for _, _, sender, _, _ in rows[1:]) and not _location_card_after_inbound(rows, account, cid, plan, now):
            if part.get("appointment_confirmation") is True and plan["receipts"]:
                detail = "面试通知已发，收到无法安全续发定位卡的新来信，已保留待核对"
                rlog.close_reply_delivery(account, cid, mid, detail)
                _brain.log_delivery(plan["trace_id"], "failed", session_key=cid, detail=detail)
            else:
                rlog.close_reply_delivery(account, cid, mid, "收到新来信，旧回复的未发部分停止", superseded=True)
            continue
        if plan["started_at"]:
            if now - plan["started_at"] > 120:
                rlog.close_reply_delivery(account, cid, mid, "本次发送未取得唯一企微回执，已保留步骤")
            continue
        registration_check = (index == 0 and 3 <= plan["retries"] < 7 and len(plan["parts"]) == 2
                              and plan["parts"][1].get("appointment_confirmation") is True
                              and _registration_visible(store, account, cid, mid, plan["in_text"]))
        recheck_appointment = registration_check or part.get("appointment_confirmation") is True
        age_limit = APPOINTMENT_RECOVERY_MAX_AGE if recheck_appointment else RECOVERY_REPLY_MAX_AGE
        retry_limit = 4 if part.get("appointment_confirmation") is True else 3
        if not authorized or now - plan["created_at"] > age_limit or (plan["retries"] >= retry_limit and not registration_check):
            rlog.close_reply_delivery(account, cid, mid, "回复步骤超过恢复时限或发送条件已变化")
            continue
        if (rows is None or cid in remote_cfg.takeover_sessions() or cid in remote_cfg.abandoned_sessions()
                or rlog.delivery_paused(account, cid, mid)):
            continue

        def history_is_current(current):
            if _location_card_after_inbound(current, account, cid, plan, time.time()):
                return True
            return current is not None and all(m[2] == account for m in current[1:]) and [
                f"{cid}:{m[0]}" for m in current[1:]] == plan["receipts"]

        def still_current():
            if "reviewed_title_requested_at" in part:
                reviewed_at = part["reviewed_title_requested_at"]
                if not 0 <= time.time() - reviewed_at < REVIEWED_TITLE_RETRY_WINDOW:
                    return False
                if term != plan["conv_name"] or _recipient_term_for_send(store, cid) != term:
                    return False
                if index == 0:
                    reviewed = {**plan, "last_step": "reviewed-title-recovery-queued",
                                "reviewed_title_requested_at": reviewed_at}
                    if not _recovered_name_still_safe(store, account, cid, reviewed, term):
                        return False
            if (cid in remote_cfg.takeover_sessions() or cid in remote_cfg.abandoned_sessions()
                    or rlog.delivery_paused(account, cid, mid)
                    or _reply_plan_identity(cfg, hint, account) != plan["identity"]):
                return False
            return history_is_current(current_history())

        if not history_is_current(rows):
            rlog.close_reply_delivery(account, cid, mid, "企微已出现其他消息，旧回复停止", superseded=True)
            continue
        binding = remote_cfg.recipient_bindings(account).get(cid) if _recipient_binding_enabled else None
        if binding and binding.get("status") != "verified":
            continue
        term = (_resolve_recipient(store, cid, binding)[0] if binding else
                _recipient_term_for_send(store, cid, allow_session=not _recipient_binding_enabled))
        search = _recipient_search_term(store, _recipient_other(account, cid), term, preserve=bool(binding)) if term else ""
        if not search and not binding and term:
            _, search, _ = _recipient_search_choice(store, cid, allow_cursor_hint=True)
        if (not term or is_system_conv(cid, term)
                or not match_target({"conv_id": cid, "conv_name": term}, cfg["target"])
                or not search or _picker_search_held(account, cid, search) or _misrouted_search_held(account, cid, search)):
            continue
        if "reviewed_title_requested_at" in part and not still_current():
            rlog.close_reply_delivery(account, cid, mid, "复核的会话或授权已变化，保留未完成步骤")
            continue
        gap = max(_LOCATION_MIN_GAP, float(cfg.get("cooldown") or 0))
        if now - _last_reply_at < gap:
            continue
        if not _check_reply_mode("online") or not desktop_send_ready("health")[0] or not compat.wait_clipboard_writable(timeout=15):
            return False
        evidence = {}
        if not rlog.begin_delivery_part(account, cid, mid, index, time.time()):
            continue
        appointment_card = part.get("appointment_confirmation") is True
        if recheck_appointment:
            permission = _brain.appointment_delivery_permission(plan["trace_id"], cid)
            if permission != "allow":
                if permission == "hold":
                    detail = "面试安排或接待状态已变化，定位卡未发送，已保留待核对"
                    rlog.close_reply_delivery(account, cid, mid, detail)
                    _brain.log_delivery(plan["trace_id"], "failed", session_key=cid, detail=detail)
                else:
                    rlog.defer_delivery_part(account, cid, mid, index, time.time() + 30,
                                             "暂时无法复核面试安排，位置卡已延后", count_failure=False)
                continue

        _last_reply_at = time.time()
        try:
            if part["kind"] == "text":
                card_next = index + 1 < len(plan["parts"]) and plan["parts"][index + 1]["kind"] == "location"
                status, detail, receipt = _send_text(
                    store, term, cid, part["body"], route="auto", log_fn=log, require_recipient=True,
                    authorize=lambda: still_current() and _check_reply_mode("online"),
                    authorize_before_paste=still_current, dispatch_guard=still_current,
                    capture_recipient=card_next, evidence=evidence, message_id=mid, part=index + 1,
                    parts=len(plan["parts"]))
            else:
                if after_text:
                    _, _, anchor, confirmed_frame = after_text
                    opened, detail = "ready", ""
                else:
                    anchor, confirmed_frame = "", None
                    opened, detail, _ = _send_text(store, term, cid, "", route="reply_card_recovery", log_fn=log,
                                                   open_only=True, authorize=still_current)
                if opened != "ready":
                    status, receipt = "deferred", ""
                else:
                    before = _location_outbound(store, cid, anchor)
                    if before is None:
                        status, detail, receipt = "deferred", "位置卡发送前无法读取企微历史", ""
                    else:
                        frame_option = {"confirmed_frame": confirmed_frame} if after_text else {}
                        status, detail, receipt = _send_opening_card(
                            store, cid, part["card"], before, anchor, still_current,
                            lambda: (not appointment_card or _brain.appointment_delivery_permission(plan["trace_id"], cid) == "allow")
                            and still_current() and _check_reply_mode("online"), **frame_option)
            if status == "sent":
                if rlog.confirm_delivery_part(account, cid, mid, index, receipt):
                    if index + 1 == len(plan["parts"]):
                        _brain.log_delivery(plan["trace_id"], "sent", session_key=cid, detail=detail, message_id=receipt)
                    elif frame := evidence.get("confirmed_card_frame"):
                        # Keep this evidence within the current operation. Leave the card in
                        # the ledger if the window changes while the normal send gap elapses.
                        time.sleep(max(0.0, _last_reply_at + gap - time.time()))
                        _resume_reply_deliveries(store, cfg, account, after_text=(cid, mid, receipt, frame))
            elif evidence.get("unsent") or status == "deferred" or (
                    part["kind"] == "location" and status == "blocked"):
                rlog.defer_delivery_part(account, cid, mid, index, time.time() + 30, detail,
                                         count_failure=not (evidence.get("deferred") or status == "deferred"))
            else:
                _brain.log_delivery(plan["trace_id"], "unknown", session_key=cid, detail=detail)
        except Exception as exc:
            log("reply_delivery_interrupted", level="warning", scope="send", message_id=mid,
                part=index + 1, exception_type=type(exc).__name__)
        return True
    return False


def _catchup_still_unanswered(store, account, row, *, after_opening=False):
    cid = row["conv_id"]
    peer = _recipient_other(account, cid)
    if not peer:
        return False
    alternate = f"S:{peer}_{account}" if cid == f"S:{account}_{peer}" else f"S:{account}_{peer}"
    if alternate != cid and rlog.recipient_recovery_other_order_uncertain(alternate, float(row["msg_time"] or 0)):
        return False
    history = _delivery_history(store, account, row["conv_id"], row["message_id"], row["msg_time"])
    if after_opening:
        history = _exclude_confirmed_opening(history, account, row["conv_id"])
    if history is None or len(history) != 1:
        return False
    _, _, _, kind, raw = history[0]
    if kind == 38 and row["in_type"] == 38:
        return bool(raw)
    expected = _normalize_outbound_text(row["in_text"] or "")
    if not expected or kind not in (0, 2, 573):
        return False
    return expected in (_opening_outbound_text(raw), _normalize_outbound_text(_pb_text(raw) or ""))


_WRONG_OPENING = "开场第 1 项未完成，已有 0 项执行成功：回读发现消息落到其他会话，请核对实际落点"


def _misrouted_opening_evidence(store, account, row):
    """One observed wrong-chat copy, no original-chat sends, and the same unanswered turn."""
    cid = row["conv_id"]
    finished = float(row["replied_at"] or 0)
    if (not finished or time.time() - finished < 15 or not _opening_account_matches(store, account)
            or not _catchup_still_unanswered(store, account, row)
            or _missing_name_recovery_history(store, account, cid, row) != 0):
        return ""
    expected = _normalize_outbound_text(row["reply_text"])
    if not expected:
        return ""
    copies = _outbound_snapshot(store, cid, include_type_zero=True,
                                sent_after=finished - 15, sent_before=finished + 2)
    matches = [key for key, value in (copies or {}).items() if value == expected]
    if len(matches) != 1:
        return ""
    other, _, mid = matches[0].rpartition(":")
    peer = _recipient_other(account, other)
    if not mid.isdigit() or not peer or peer == _recipient_other(account, cid):
        return ""
    if _CONTACT_GREETING.fullmatch((row["in_text"] or "").strip()):
        # Never search for the common greeting or retry the failed nickname.
        return mid if _visible_opening_candidate(store, cid) else ""
    return mid if _inbound_search_anchor(store, account, cid) else ""


def _misrouted_greeting(row):
    """Keep the unread-only route across a restart, using the existing recovery journal."""
    if row.get("scene") != "开场" or not _CONTACT_GREETING.fullmatch((row["in_text"] or "").strip()):
        return False
    with rlog._welcome_conn() as db:
        return db.execute("""SELECT 1 FROM reply_recoveries WHERE conv_id=? AND message_id=?
                             AND previous_error=? LIMIT 1""",
                          (row["conv_id"], row["message_id"], _WRONG_OPENING)).fetchone() is not None


def _restore_misrouted_opening(store, cfg, account, cutoff):
    """Use the ordinary catch-up queue exactly once for a proven first-item misroute."""
    if _recipient_binding_enabled or rlog._queue_account != account:
        return False
    eligible = f"""scene='开场' AND status='unknown' AND last_step='unknown'
        AND attempts=1 AND msg_time>=? AND error=? AND reply_text<>''
        AND NOT {rlog._RECOVERY_HAS_NEWER_MESSAGE}
        AND NOT EXISTS (SELECT 1 FROM reply_log other WHERE other.conv_id=selected.conv_id
                        AND other.id<>selected.id AND other.status IN ('sent','unknown'))
        AND NOT EXISTS (SELECT 1 FROM opening_cards WHERE conv_id=selected.conv_id)
        AND NOT EXISTS (SELECT 1 FROM welcome_deliveries WHERE conv_id=selected.conv_id AND state<>'cancelled')
        AND NOT EXISTS (SELECT 1 FROM reply_recoveries WHERE conv_id=selected.conv_id AND message_id=selected.message_id)
        AND NOT EXISTS (SELECT 1 FROM reply_queue_overrides WHERE account_id=? AND conv_id=selected.conv_id AND paused=1)"""
    params = (cutoff, _WRONG_OPENING, account)
    with rlog._welcome_conn() as db:
        rows = db.execute(f"SELECT * FROM reply_log selected WHERE {eligible} ORDER BY msg_time DESC LIMIT 10",
                          params).fetchall()
    for raw in rows:
        row = dict(raw)
        cid = row["conv_id"]
        if (not _recipient_other(account, cid) or cid in remote_cfg.takeover_sessions()
                or cid in remote_cfg.abandoned_sessions() or not match_target(row, cfg["target"])
                or is_system_conv(cid, row["conv_name"])):
            continue
        wrong_mid = _misrouted_opening_evidence(store, account, row)
        if not wrong_mid:
            continue
        with rlog._welcome_conn() as db:
            db.execute("BEGIN IMMEDIATE")
            changed = db.execute(f"""UPDATE reply_log AS selected SET status='pending',
                last_step='catchup-queued',error=NULL,attempts=0 WHERE {eligible}
                AND id=? AND replied_at=? AND reply_text=?""",
                (*params, row["id"], row["replied_at"], row["reply_text"])).rowcount
            if not changed:
                continue
            db.execute("""INSERT INTO reply_recoveries
                (conv_id,message_id,operator,reason,previous_status,previous_error,requested_at)
                VALUES (?,?,?,?,'unknown',?,?)""",
                (cid, row["message_id"], "自动补回", f"已核对其他会话出站 {wrong_mid} 和原私聊零出站",
                 row["error"], time.time()))
        log("misrouted_opening_reconciled", scope="queue", conv_id=cid, message_id=row["message_id"])
        return True
    return False


def _visible_opening_candidate(store, cid, *, read_pair=None, draft=""):
    """Observe a changed list before spending a recovery on an exhausted search."""
    now = time.monotonic()
    probes = vars(store).setdefault("_next_unread_observation", {})
    if now < probes.get(cid, 0):
        return False
    probes[cid] = now + 60
    field = _recipient_search_field()
    if not field:
        return False
    cursors = recipient_locator.cursor_snapshot(store)
    if read_pair:
        if not draft and read_pair[-1] != "job" and getattr(_brain, "reply_provider", "") == "agent":
            draft = _first_opening_text(_brain.opening())
        return bool(cid in cursors and cursors[cid][2] == 0 and _opening_pair_row(read_pair, field[0], draft))
    return bool(cursors.get(cid, (0, 0, 0))[2] > 0 and _unread_row(store, cid, cursors, field[0]))


def _restore_history_search(store, cfg, account, cutoff):
    """Recover a proven unsent opening. Bound transient vetoes across restarts."""
    if _recipient_binding_enabled or rlog._queue_account != account:
        return False
    unread_reason = "零出站已复核，独立核对记录行及清理旧草稿前后的原私聊"
    clock_reason = "零出站已复核，按未读行的预览时间重新定位原私聊"
    greeting_reason = "零出站已复核，按最新非系统消息和原私聊游标复核新客"
    order_reason = "零出站已复核，按原消息时间和在列会话顺序复核未读私聊"
    visible_reason = "原未读行已可定位，重新核对未发送的原私聊"
    pair_reason = "零出站已复核，核对添加好友与后续来信的两个时间和内容"
    legacy_read_pair = {"未读已变化，原私聊两个时间和来信均可复核", "按原会话两条来信复核独立时间行和正文",
                        "按原会话独立核对同一帧内两条来信和两个时间"}
    legacy_read_pair.add("按原会话两个时间复核同一画面中的问候与放大短句")
    legacy_read_pair.add("按原会话两个时间复核同一画面的左侧来信和问候")
    legacy_read_pair.add("核对原会话两个时刻及标准问候中相同的首字")
    legacy_read_pair.add("在选中草稿前后核对同一聊天区的时刻与原文")
    legacy_read_pair.add("按原始消息与日期校验，固定已核准的聊天范围复核草稿")
    read_pair_reason = "按原会话逐行核对日期、来信及已选聊天范围"
    aligned_reason = "核对跨日原好友事件、居中时间和同一分钟的两条左侧来信"
    history_reason = "零出站已复核，在同一稳定画面内核对原私聊标题和独有来信"
    eligible = f"""selected.status='held' AND selected.last_step='recipient-blocked'
        AND selected.attempts=0 AND selected.msg_time>=? AND selected.error IN (?,?,?)
        AND NOT {rlog._RECOVERY_HAS_NEWER_MESSAGE}
        AND NOT EXISTS (SELECT 1 FROM reply_log other WHERE other.conv_id=selected.conv_id
                        AND (other.status IN ('sent','unknown') OR other.last_step IN ('sending','partial')))
        AND NOT EXISTS (SELECT 1 FROM opening_cards WHERE conv_id=selected.conv_id)
        AND NOT EXISTS (SELECT 1 FROM welcome_deliveries WHERE conv_id=selected.conv_id AND state<>'cancelled')
        AND NOT EXISTS (SELECT 1 FROM reply_queue_overrides WHERE account_id=? AND conv_id=selected.conv_id AND paused=1)
        AND NOT EXISTS (SELECT 1 FROM reply_plans WHERE conv_id=selected.conv_id AND attempted<>0)
        AND NOT EXISTS (SELECT 1 FROM reply_recoveries r WHERE r.conv_id=selected.conv_id
                        AND r.message_id=selected.message_id AND (r.finished_at IS NULL
                            OR r.operator<>'自动补回' OR r.outcome<>'held'))
        AND (SELECT COUNT(*) FROM reply_recoveries r WHERE r.conv_id=selected.conv_id
             AND r.message_id=selected.message_id AND r.reason=?) <
            CASE WHEN selected.error=? AND selected.replied_at<=? THEN 2 ELSE 1 END"""
    # Only allow a delayed, second identity check for a transient pre-send veto.
    # A stuck search or ambiguous result still requires new evidence.
    day_start = datetime.fromtimestamp(cutoff).replace(hour=0, minute=0, second=0, microsecond=0).timestamp()
    params = (day_start, _AMBIGUOUS_RECIPIENT, _STUCK_SEARCH, _RECIPIENT_BLOCKED, account,
              history_reason, _RECIPIENT_BLOCKED, time.time() - 120)
    with rlog._welcome_conn() as db:
        rows = db.execute(f"SELECT * FROM reply_log selected WHERE {eligible} ORDER BY msg_time DESC", params).fetchall()
    unread_targets = recipient_locator.unread_targets(store) if rows else set()
    for raw in rows:
        row = dict(raw)
        cid = row["conv_id"]
        unread = cid in unread_targets
        if (not _recipient_other(account, cid) or cid in remote_cfg.takeover_sessions()
                or cid in remote_cfg.abandoned_sessions() or is_system_conv(cid, row["conv_name"])
                or not match_target(row, cfg["target"]) or not _opening_account_matches(store, account)
                or _missing_name_recovery_history(store, account, cid, row) != 0
                or not _catchup_still_unanswered(store, account, row)):
            continue
        pair = _opening_clock_pair(store, account, cid)
        if row["msg_time"] < cutoff and (unread or not pair or _history_day(pair[2]) != 1):
            continue
        if pair and pair[0] != str(row["message_id"]):
            continue
        if not unread and not pair and not _inbound_search_anchor(store, account, cid):
            continue
        source_anchor = None
        if unread and _JOB_SOURCE.fullmatch(str(row.get("in_text") or "").strip()):
            source_anchor = _inbound_search_anchor(store, account, cid)
        recovery_reason = unread_reason if unread else history_reason
        alias = row["conv_name"] or ""
        short_alias = alias in (cid, _UNNAMED_CHAT) or not _opening_recovery_term_safe(_recipient_search_key(alias))
        delayed = (unread and short_alias and row["error"] in (_AMBIGUOUS_RECIPIENT, _STUCK_SEARCH)
                   and 3600 <= time.time() - row["msg_time"] < 86400 and time.time() - row["replied_at"] >= 120)
        # Keep screen reads outside the write transaction. Re-read the ledger
        # and recheck the live row and all cursors again before sending.
        visible = False
        # Older clients recorded pair_reason even when the actual route was
        # unread navigation. A read conversation requires a different proof.
        read_pair = pair if not unread else None
        aligned_retry = (read_pair and len(read_pair) == 6 and _history_day(read_pair[2]) == 1
                         and row["error"] == _STUCK_SEARCH and time.time() - row["replied_at"] >= 120)
        if delayed or read_pair:
            with rlog._welcome_conn() as db:
                previous = {item[0] for item in db.execute("""SELECT reason FROM reply_recoveries
                    WHERE conv_id=? AND message_id=?""", (cid, row["message_id"]))}
            if (read_pair and aligned_reason not in previous
                    and (read_pair_reason not in previous or aligned_retry)):
                visible = _visible_opening_candidate(store, cid, read_pair=read_pair)
            elif delayed and order_reason in previous and visible_reason not in previous:
                visible = _visible_opening_candidate(store, cid)
        with rlog._welcome_conn() as db:
            db.execute("BEGIN IMMEDIATE")
            tried = {item[0] for item in db.execute("""SELECT reason FROM reply_recoveries
                WHERE conv_id=? AND message_id=?""", (cid, row["message_id"]))}
            if aligned_reason in tried or (read_pair_reason in tried and not aligned_retry):
                continue
            if legacy_read_pair.intersection(tried) and not (read_pair and row["error"] == _STUCK_SEARCH
                                                              and time.time() - row["replied_at"] >= 120):
                continue
            if read_pair:
                if (tried or len(read_pair) == 6 or row["msg_time"] < cutoff) and not visible:
                    continue
                recovery_reason = aligned_reason if aligned_retry else read_pair_reason
            elif visible_reason in tried or (not unread and unread_reason in tried):
                continue
            elif order_reason in tried:
                if not visible:
                    continue
                recovery_reason = visible_reason
            elif delayed and (tried.intersection((clock_reason, pair_reason, greeting_reason))
                              or (row["error"] == _STUCK_SEARCH and unread_reason in tried)):
                recovery_reason = order_reason
            elif unread:
                if pair_reason in tried:
                    continue
                if history_reason in tried:
                    continue
                if greeting_reason in tried:
                    continue
                if (unread_reason in tried and row["error"] == _STUCK_SEARCH
                        and str(row.get("in_text") or "").strip()
                        and time.time() - row["replied_at"] >= 120 and time.time() - row["msg_time"] < 3600):
                    recovery_reason = greeting_reason
                elif (unread_reason in tried and source_anchor and source_anchor[0] == str(row["message_id"])
                        and time.time() - row["replied_at"] >= 120):
                    recovery_reason = history_reason
                elif clock_reason in tried:
                    continue
                elif unread_reason in tried:
                    # Allow one more lookup once the relative timestamp can
                    # switch to a clock. Never repeat it across restarts.
                    if (row["error"] != _AMBIGUOUS_RECIPIENT or time.time() - row["msg_time"] < 1800
                            or time.time() - row["replied_at"] < 120):
                        continue
                    recovery_reason = clock_reason
            changed = db.execute(f"""UPDATE reply_log AS selected SET status='pending',
                last_step='catchup-queued',error=NULL WHERE {eligible} AND id=? AND replied_at=?""",
                (*params, row["id"], row["replied_at"])).rowcount
            if not changed:
                continue
            db.execute("""INSERT INTO reply_recoveries
                (conv_id,message_id,operator,reason,previous_status,previous_error,requested_at)
                VALUES (?,?,'自动补回',?,'held',?,?)""",
                (cid, row["message_id"], recovery_reason, row["error"], time.time()))
        log("history_search_queued", scope="queue", conv_id=cid, message_id=row["message_id"])
        return True
    return False


def _unsent_text_plan(store, account, row):
    """Veto an old draft if any conversation has a possible copy since its inbound."""
    if not isinstance(row["draft"], str) or not row["draft"].strip():
        return False
    expected = _normalize_outbound_text(row["draft"])
    try:
        with closing(store._conn("message.db")) as db:
            sent = db.execute("""SELECT content FROM message_table WHERE CAST(sender_id AS TEXT)=?
                AND send_time>=? AND content_type IN (0,2,573)""", (account, row["msg_time"]))
            for (raw,) in sent:
                text = _normalize_outbound_text(_decoded_outbound_text(raw))
                if not text or text == expected:
                    return False
        return True
    except (OSError, sqlite3.Error, ValueError, TypeError, AttributeError):
        return False


def _reviewed_followup_plan(store, account, row, identity, search):
    """Recheck a reserved single text without clearing its crash protection."""
    cid, mid = row["conv_id"], row["message_id"]
    with rlog._welcome_conn() as db:
        plan = db.execute("""SELECT * FROM reply_plans
            WHERE account_id=? AND conv_id=? AND message_id=? AND attempted=1""",
                          (account, cid, mid)).fetchone()
        if not plan:
            return None
        reviews = db.execute("""SELECT operator,previous_error,outcome,outcome_error,finished_at
            FROM reply_recoveries WHERE conv_id=? AND message_id=? ORDER BY id DESC""", (cid, mid)).fetchall()
        previous = db.execute("""SELECT reply_text FROM reply_log WHERE conv_id=? AND msg_time<?
            AND scene='Agent' AND last_step='sent-confirmed' ORDER BY msg_time DESC,id DESC LIMIT 1""",
                              (cid, row["msg_time"])).fetchone()
    # The resident may only retry a fresh draft. An operator can separately
    # review an older pre-paste veto through --verified-unsent --title-recovery.
    if not reviews or reviews[0]["finished_at"] is not None or reviews[0]["previous_error"] != _RECIPIENT_BLOCKED:
        raise ValueError("缺少本轮收件人复核记录")
    automatic = reviews[0]["operator"] == "自动补回"
    if (automatic and len(reviews) != 1) or any(
            r["previous_error"] != _RECIPIENT_BLOCKED or r["outcome"] != "held"
            or r["outcome_error"] != _RECIPIENT_BLOCKED for r in reviews[1:]):
        raise ValueError("该轮已有恢复记录，请核对出站")
    age_limit = 600 if automatic else 4 * 3600
    if (not previous or not previous[0]
            or plan["identity"] != identity or account != rlog._queue_account or row["scene"] != "Agent"
            or _reply_source_identity()[0] != "agent" or not remote_cfg.recipient_binding_account_active(account)
            or not 0 <= time.time() - plan["created_at"] <= age_limit or _history_day(row["msg_time"]) != 0
            or not search or _search_needs_cursor(store, account, _recipient_other(account, cid), search)
            or _picker_search_held(account, cid, search) or not _catchup_still_unanswered(store, account, row)):
        raise ValueError("未发答复的会话、时效或岗位核验失败")
    result = json.loads(plan["response_json"])
    body = result.get("reply")
    if (not result.get("ok") or result.get("skip") or not isinstance(body, str) or result.get("parts") != [body]
            or result.get("medias") or result.get("plan") or result.get("location_card")
            or result.get("appointment_confirmation") or core_send.split_media_marks(body)[1]
            or not _unsent_text_plan(store, account, {**row, "draft": body})):
        raise ValueError("无法确认只有一条未发文字")
    with closing(store._conn("message.db")) as db:
        prior = db.execute("""SELECT content,content_type FROM message_table WHERE conversation_id=?
            AND CAST(sender_id AS TEXT)=? AND send_time<? ORDER BY send_time DESC,message_id DESC LIMIT 1""",
                           (cid, account, row["msg_time"])).fetchone()
    if not prior or _read_message_text(*prior).strip() != previous[0].strip():
        raise ValueError("原私聊的上条出站与程序回执不一致")
    return result


def _restore_opening_answer(store, cfg, account, cutoff):
    """Restore a text-only answer after the opening and location have both been verified."""
    if _recipient_binding_enabled or rlog._queue_account != account:
        return False
    previous_reason = "开场已确认，独立核对已选会话时刻和原来信"
    last_reason = "保持原聊天边界复核回车前拦截的岗位问题"
    region_reason = "核对岗位提问与原聊天完整画面，恢复回车前拦截的单条答复"
    preview_reason = "按原来信的独有分句或完整预览复核单条岗位答复"
    isolated_reason = "按同帧独立来信和原会话记录复核未发的岗位答复"
    line_reason = "按原会话末行完整文字复核未发的岗位答复"
    reason = "逐行核对日期、上条独有答复和最新来信"
    eligible = f"""SELECT selected.*,c.text_id,c.message_id AS card_id,c.trigger_id,
                   EXISTS(SELECT 1 FROM reply_recoveries r WHERE r.conv_id=selected.conv_id
                          AND r.message_id=selected.message_id AND r.reason=?) AS retried_line,
                   p.attempted,json_extract(p.response_json,'$.parts[0]') AS draft FROM reply_log selected
        JOIN opening_cards c ON c.conv_id=selected.conv_id
        JOIN reply_plans p ON p.conv_id=selected.conv_id AND p.message_id=selected.message_id
        WHERE p.account_id=? AND c.state='sent' AND selected.msg_time>=?
        AND selected.status='held' AND selected.scene='Agent' AND selected.attempts=0
        AND ((p.attempted=0 AND selected.last_step='recipient-blocked' AND (
             (selected.error=? AND c.trigger_id=selected.message_id) OR
             (c.trigger_id<>selected.message_id AND selected.replied_at<=? AND (
               (selected.error=? AND NOT EXISTS (SELECT 1 FROM reply_recoveries r
                   WHERE r.conv_id=selected.conv_id AND r.message_id=selected.message_id))
               OR (selected.error=? AND EXISTS (SELECT 1 FROM reply_recoveries r
                  WHERE r.conv_id=selected.conv_id AND r.message_id=selected.message_id
                    AND r.reason IN (?, ?, ?, ?, ?, '开场已确认，按原问题整句或独有时刻和上条回复复核',
                                        '开场正文和定位卡均已确认，仅恢复原问题的未发答复')))))))
          OR (selected.in_text IN ('你好','您好') AND c.trigger_id<>selected.message_id
              AND selected.replied_at<=? AND NOT EXISTS (SELECT 1 FROM reply_recoveries r
                  WHERE r.conv_id=selected.conv_id AND r.message_id=selected.message_id)
              AND ((p.attempted=1 AND selected.last_step='held' AND selected.error=?)
                OR (p.attempted=0 AND selected.last_step='recipient-blocked' AND selected.error=?)))
          OR (p.attempted=1 AND selected.last_step='held' AND selected.error=?
              AND c.trigger_id<>selected.message_id AND selected.replied_at<=?
              AND EXISTS (SELECT 1 FROM reply_recoveries r WHERE r.conv_id=selected.conv_id
                  AND r.message_id=selected.message_id AND r.reason IN (?,?,?) AND r.outcome_error=selected.error)))
        AND json_valid(p.response_json) AND json_array_length(p.response_json,'$.parts')=1
        AND json_array_length(p.response_json,'$.medias')=0 AND json_extract(p.response_json,'$.location_card') IS NULL
        AND NOT {rlog._RECOVERY_HAS_NEWER_MESSAGE} AND NOT {rlog._UNCERTAIN_CONVERSATION_SEND}
        AND NOT EXISTS (SELECT 1 FROM reply_queue_overrides WHERE account_id=p.account_id AND conv_id=p.conv_id AND paused=1)
        AND NOT EXISTS (SELECT 1 FROM reply_deliveries WHERE conv_id=p.conv_id AND message_id=p.message_id)
        AND NOT EXISTS (SELECT 1 FROM reply_recoveries r WHERE r.conv_id=p.conv_id AND r.message_id=p.message_id
            AND (r.finished_at IS NULL OR r.operator<>'自动补回' OR r.reason=? OR r.outcome IS NOT 'held'))"""
    day_start = datetime.fromtimestamp(cutoff).replace(hour=0, minute=0, second=0, microsecond=0).timestamp()
    params = (line_reason, account, day_start, _STUCK_SEARCH, time.time() - 30, _AMBIGUOUS_RECIPIENT,
              _STUCK_SEARCH, previous_reason, region_reason, preview_reason, isolated_reason, line_reason,
              time.time() - 120, _RECIPIENT_BLOCKED, _STUCK_SEARCH,
              _RECIPIENT_BLOCKED, time.time() - 120,
              previous_reason, last_reason, _GENERATION_RETRY_REASON, reason)
    with rlog._welcome_conn() as db:
        rows = db.execute(eligible, params).fetchall()
    for raw in rows:
        row = dict(raw)
        cid, mid = row["conv_id"], row["message_id"]
        question = _bubble_line(row["in_text"] or "")
        if (cid in remote_cfg.takeover_sessions() or cid in remote_cfg.abandoned_sessions()
                or is_system_conv(cid, row["conv_name"]) or not match_target(row, cfg["target"])):
            continue
        same_turn = row["trigger_id"] == mid
        returning = not same_turn and question in ("你好", "您好")
        dated = row["msg_time"] < cutoff or row["retried_line"]
        if dated and (same_turn or _history_day(row["msg_time"]) != 1):
            continue
        if same_turn:
            if not _GREETING_QUESTION.fullmatch(question) or not _unique_question_body(store, cid, mid, question):
                continue
            history = _delivery_history(store, account, cid, mid, row["msg_time"])
            if not history or [f"{cid}:{entry[0]}" for entry in history[1:]] != [row["text_id"], row["card_id"]]:
                continue
        else:
            # A failed unread transition may have opened the intended chat. Only
            # switch to history navigation after it is read and there is an
            # independent, unique incoming question. Never repeat a name lookup.
            if (not row["text_id"] or not row["card_id"]
                    or not _opening_account_matches(store, account)
                    or (not returning and (len(question) < 4 or not _JOB_QUESTION.search(question)))):
                continue
            cursor = recipient_locator.cursor_snapshot(store).get(cid)
            if not cursor or cursor[2] != 0:
                continue
        anchor = _inbound_search_anchor(store, account, cid)
        if returning or dated or anchor != (mid, _job_question_clause(question) or question):
            timed = None if same_turn else _timed_job_question(store, account, cid, mid)
            if not timed or not _visible_opening_candidate(store, cid, read_pair=timed, draft=row["draft"]):
                continue
        if not _catchup_still_unanswered(store, account, row, after_opening=same_turn):
            continue
        if row["attempted"] or dated or returning:
            # Older clients reserved a plan before the final recipient check.
            # Only a pre-Enter veto with no possible matching outbound can resume.
            if not _unsent_text_plan(store, account, row):
                continue
        with rlog._welcome_conn() as db:
            db.execute("BEGIN IMMEDIATE")
            current = db.execute(eligible + " AND selected.id=? AND selected.replied_at=?",
                                 (*params, row["id"], row["replied_at"])).fetchone()
            if not current or current["attempted"] != row["attempted"] or current["draft"] != row["draft"]:
                continue
            db.execute("DELETE FROM reply_plans WHERE account_id=? AND conv_id=? AND message_id=? AND attempted=?",
                       (account, cid, mid, row["attempted"]))
            step = "catchup-after-opening" if same_turn else "catchup-queued"
            db.execute("UPDATE reply_log SET status='pending', last_step=?,error=NULL WHERE id=?", (step, row["id"]))
            db.execute("""INSERT INTO reply_recoveries
                (conv_id,message_id,operator,reason,previous_status,previous_error,requested_at)
                VALUES (?,?,'自动补回',?,'held',?,?)""", (cid, mid, reason, row["error"], time.time()))
        # Regenerating the answer may change its first words. Retain only a
        # short navigation hint for this exact turn, never an address or proof.
        store._recovery_draft_hint = (cid, mid, "".join((row["draft"] or "").split())[:4])
        log("opening_answer_queued", scope="queue", message_id=mid)
        return True
    return False


def _restore_expired_media(store, cfg, account, cutoff):
    """Replan one proven pre-send failure, including holds from the old TTL check."""
    if _recipient_binding_enabled or rlog._queue_account != account:
        return False
    expired = "Agent 暂停，待人工处理：ValueError: 待发计划的配置、来信或有效期已变化，请核对后处理"
    reason = "原私聊最新素材请求未发送，按当前配置重新生成"
    eligible = f"""SELECT selected.* FROM reply_log selected
        JOIN reply_plans p ON p.conv_id=selected.conv_id AND p.message_id=selected.message_id
        WHERE p.account_id=? AND p.attempted=0 AND p.created_at<?
        AND selected.status='held' AND selected.attempts=0 AND selected.msg_time>=?
        AND ((selected.last_step='recipient-blocked' AND selected.error=?)
             OR (selected.last_step='held' AND selected.error=? AND EXISTS (
                 SELECT 1 FROM reply_recoveries r WHERE r.conv_id=p.conv_id AND r.message_id=p.message_id
                   AND r.previous_error=? AND r.outcome_error=selected.error)))
        AND json_valid(p.response_json) AND json_extract(p.response_json,'$.medias[0][0]') IN ('image','video','图片','视频')
        AND NOT {rlog._RECOVERY_HAS_NEWER_MESSAGE}
        AND NOT {rlog._UNCERTAIN_CONVERSATION_SEND}
        AND NOT EXISTS (SELECT 1 FROM reply_queue_overrides WHERE account_id=p.account_id AND conv_id=p.conv_id AND paused=1)
        AND NOT EXISTS (SELECT 1 FROM welcome_deliveries WHERE conv_id=p.conv_id AND state NOT IN ('sent','cancelled'))
        AND NOT EXISTS (SELECT 1 FROM reply_deliveries WHERE conv_id=p.conv_id AND message_id=p.message_id)
        AND NOT EXISTS (SELECT 1 FROM reply_recoveries r WHERE r.conv_id=p.conv_id AND r.message_id=p.message_id
            AND (r.finished_at IS NULL OR r.operator<>? OR r.reason<>? OR r.outcome IS NOT 'held'
                 OR r.previous_error IS NOT ? OR r.outcome_error IS NOT ?))"""
    params = (account, time.time() - 600, cutoff, _STUCK_SEARCH, expired, _STUCK_SEARCH,
              rlog._CATCHUP_OPERATOR, rlog._CATCHUP_AUDIT_REASON, _STUCK_SEARCH, expired)
    with rlog._welcome_conn() as db:
        rows = db.execute(eligible + " ORDER BY selected.msg_time DESC", params).fetchall()
    for raw in rows:
        row = dict(raw)
        cid, mid = row["conv_id"], row["message_id"]
        if (not re.fullmatch(r"(?:视频|图片|照片)发一下[。!！]?", str(row["in_text"]).strip())
                or not _recipient_other(account, cid) or is_system_conv(cid, row["conv_name"])
                or cid in remote_cfg.takeover_sessions() or cid in remote_cfg.abandoned_sessions()
                or not match_target(row, cfg["target"]) or not _opening_account_matches(store, account)
                or not _inbound_search_anchor(store, account, cid)
                or not _catchup_still_unanswered(store, account, row)):
            continue
        flow = _flow_store().get(cid)
        if flow and flow["phase"] not in ("expired", "followup_sent", "replied"):
            continue
        with rlog._welcome_conn() as db:
            db.execute("BEGIN IMMEDIATE")
            if not db.execute(eligible + " AND selected.id=? AND selected.replied_at=?",
                              (*params, row["id"], row["replied_at"])).fetchone():
                continue
            db.execute("DELETE FROM reply_plans WHERE account_id=? AND conv_id=? AND message_id=? AND attempted=0",
                       (account, cid, mid))
            db.execute("UPDATE reply_log SET status='pending', last_step='catchup-queued',error=NULL WHERE id=?",
                       (row["id"],))
            db.execute("""INSERT INTO reply_recoveries
                (conv_id,message_id,operator,reason,previous_status,previous_error,requested_at)
                VALUES (?,?,'自动补回',?,'held',?,?)""", (cid, mid, reason, row["error"], time.time()))
        log("media_replan_queued", scope="queue", conv_id=cid, message_id=mid)
        return True
    return False


def _restore_generation_failure(store, cfg, account, cutoff):
    """Retry a transient model failure once, only before any delivery was attempted."""
    if not account or account != rlog._queue_account or _reply_source_identity()[0] != "agent":
        return False
    eligible = f"""SELECT selected.* FROM reply_log selected
        WHERE selected.status='held' AND selected.last_step='held' AND selected.attempts=0
        AND selected.msg_time>=? AND selected.replied_at<=?
        AND (selected.error GLOB 'Agent 暂停，待人工处理：ValueError: 模型返回 HTTP 50[234]：*'
             OR selected.error='Agent 暂停，待人工处理：ValueError: 请求模型服务超时')
        AND {rlog._HAS_INBOUND_TEXT.format(row="selected")}
        AND NOT {rlog._RECOVERY_HAS_NEWER_MESSAGE} AND NOT {rlog._UNCERTAIN_CONVERSATION_SEND}
        AND NOT EXISTS (SELECT 1 FROM reply_queue_overrides WHERE account_id=? AND conv_id=selected.conv_id AND paused=1)
        AND NOT EXISTS (SELECT 1 FROM reply_plans WHERE conv_id=selected.conv_id AND message_id=selected.message_id)
        AND NOT EXISTS (SELECT 1 FROM reply_deliveries WHERE conv_id=selected.conv_id AND message_id=selected.message_id)
        AND NOT EXISTS (SELECT 1 FROM reply_recoveries WHERE conv_id=selected.conv_id AND message_id=selected.message_id)
        AND NOT EXISTS (SELECT 1 FROM welcome_deliveries WHERE conv_id=selected.conv_id AND state NOT IN ('sent','cancelled'))"""
    params = (cutoff, time.time() - 60, account)
    with rlog._welcome_conn() as db:
        rows = db.execute(eligible + " ORDER BY selected.msg_time DESC", params).fetchall()
    for raw in rows:
        row = dict(raw)
        cid, mid = row["conv_id"], row["message_id"]
        if (cid in remote_cfg.takeover_sessions() or cid in remote_cfg.abandoned_sessions()
                or is_system_conv(cid, row["conv_name"]) or not match_target(row, cfg["target"])
                or not _opening_account_matches(store, account) or not _catchup_still_unanswered(store, account, row)):
            continue
        with rlog._welcome_conn() as db:
            db.execute("BEGIN IMMEDIATE")
            if not db.execute(eligible + " AND selected.id=? AND selected.replied_at=?",
                              (*params, row["id"], row["replied_at"])).fetchone():
                continue
            db.execute("UPDATE reply_log SET status='pending',last_step='catchup-queued',error=NULL WHERE id=?", (row["id"],))
            db.execute("""INSERT INTO reply_recoveries
                (conv_id,message_id,operator,reason,previous_status,previous_error,requested_at)
                VALUES (?,?,'自动补回',?,'held',?,?)""",
                       (cid, mid, _GENERATION_RETRY_REASON, row["error"], time.time()))
        log("generation_retry_queued", scope="queue", message_id=mid)
        return True
    return False


def _restore_skipped_visit_answer(store, cfg, account, cutoff):
    """Re-evaluate a skipped merged answer to an observed weekday visit invitation once."""
    if _recipient_binding_enabled or rlog._queue_account != account:
        return False
    eligible = f"""SELECT selected.* FROM reply_log selected
        WHERE selected.status='skipped' AND selected.last_step='skipped' AND selected.attempts=0
        AND selected.error='模型判断这条不必回复' AND selected.msg_time>=? AND instr(selected.dify_turn,char(10))>0
        AND NOT {rlog._RECOVERY_HAS_NEWER_MESSAGE} AND NOT {rlog._UNCERTAIN_CONVERSATION_SEND}
        AND NOT EXISTS (SELECT 1 FROM reply_queue_overrides WHERE account_id=? AND conv_id=selected.conv_id AND paused=1)
        AND NOT EXISTS (SELECT 1 FROM reply_plans WHERE conv_id=selected.conv_id AND message_id=selected.message_id)
        AND NOT EXISTS (SELECT 1 FROM reply_deliveries WHERE conv_id=selected.conv_id AND message_id=selected.message_id)
        AND NOT EXISTS (SELECT 1 FROM reply_recoveries WHERE conv_id=selected.conv_id AND message_id=selected.message_id)"""
    with rlog._welcome_conn() as db:
        rows = db.execute(eligible, (cutoff, account)).fetchall()
    for raw in rows:
        row = dict(raw)
        cid, mid = row["conv_id"], row["message_id"]
        answers = row["dify_turn"].splitlines()
        if (len(answers) != 2 or any(reply not in ("好", "好的", "可以", "行", "能") for reply in answers)
                or cid in remote_cfg.takeover_sessions() or cid in remote_cfg.abandoned_sessions()
                or is_system_conv(cid, row["conv_name"]) or not match_target(row, cfg["target"])
                or not _catchup_still_unanswered(store, account, row)):
            continue
        recent = [item for item in store.messages(cid, limit=6) if item["type"] != 1011][-3:]
        if len(recent) != 3:
            continue
        prompt, first, last = recent
        peer = _recipient_other(account, cid)
        text = prompt["text"]
        if (str(last["id"]) != mid or str(prompt["sender_id"]) != account
                or any(str(item["sender_id"]) != peer for item in (first, last))
                or [first["text"], last["text"]] != answers or not 0 < last["time"] - prompt["time"] <= 600
                or len(re.findall(r"[?？]", text)) != 1
                or not re.search(r"(?:周|星期)[日天一二三四五六][^?？。]{1,30}(?:能|方便|可以)(?:过来|来|到)[^?？。]{0,60}(?:看车间|面试)吗[?？]", text)):
            continue
        with rlog._welcome_conn() as db:
            db.execute("BEGIN IMMEDIATE")
            previous = db.execute("""SELECT reply_text FROM reply_log WHERE conv_id=? AND scene='Agent'
                AND status='sent' AND last_step='sent-confirmed' AND msg_time<? ORDER BY msg_time DESC,id DESC LIMIT 1""",
                (cid, row["msg_time"])).fetchone()
            if not previous or previous[0] != text or not db.execute(eligible + " AND selected.id=?",
                                                                     (cutoff, account, row["id"])).fetchone():
                continue
            db.execute("UPDATE reply_log SET status='pending',last_step='catchup-queued',error=NULL WHERE id=?", (row["id"],))
            db.execute("""INSERT INTO reply_recoveries
                (conv_id,message_id,operator,reason,previous_status,previous_error,requested_at)
                VALUES (?,?,'自动补回','复核已发到厂邀约后的连续短答','skipped',?,?)""",
                (cid, mid, row["error"], time.time()))
        log("visit_answer_queued", scope="queue", message_id=mid)
        return True
    return False


def _restore_catchup(store, cfg, account):
    cutoff = time.time() - 24 * 3600
    if (_restore_misrouted_opening(store, cfg, account, cutoff)
            or _restore_generation_failure(store, cfg, account, cutoff)
            or _restore_history_search(store, cfg, account, cutoff)
            or _restore_opening_answer(store, cfg, account, cutoff)
            or _restore_skipped_visit_answer(store, cfg, account, cutoff)
            or _restore_expired_media(store, cfg, account, cutoff)):
        return
    if _recipient_binding_enabled and not remote_cfg.recipient_binding_account_active(account):
        return
    bindings = remote_cfg.recipient_bindings(account) if _recipient_binding_enabled else {}
    for row in rlog.catchup_candidates(account, cutoff):
        cid, mid = row["conv_id"], row["message_id"]
        if cid in remote_cfg.takeover_sessions() or cid in remote_cfg.abandoned_sessions():
            continue
        binding = bindings.get(cid)
        if binding and binding.get("status") != "verified":
            continue
        if binding:
            name, _ = _resolve_recipient(store, cid, binding)
            search = _recipient_search_term(store, _recipient_other(account, cid), name, preserve=True)
        else:
            name, search, _ = _recipient_search_choice(store, cid, allow_session=not _recipient_binding_enabled)
        original = row["conv_name"]
        # A new request for an attachment can follow older, partial deliveries.
        # Only the latest unattempted turn is eligible for the one-shot catch-up.
        media_retry = (row["error"] == _STUCK_SEARCH and not binding
                       and re.fullmatch(r"(?:视频|图片|照片)发一下[。!！]?", str(row["in_text"]).strip())
                       and _inbound_search_anchor(store, account, cid))
        if (not name or (not media_retry and _same_ambiguous_search(store, account, _recipient_other(account, cid), row, name, search))
                or is_system_conv(cid, name) or is_system_conv(cid, original)
                or not match_target({"conv_id": cid, "conv_name": name}, cfg["target"])
                or not search or _misrouted_search_held(account, cid, search)
                or not _catchup_still_unanswered(store, account, row)):
            continue
        flow = _flow_store().get(cid)
        if flow and flow["phase"] not in ("expired", "followup_sent", "replied"):
            continue
        if rlog.queue_catchup(account, cid, mid, cutoff):
            log("reply_catchup_queued", scope="queue", conv_id=cid, message_id=mid)
            break


def drain(store: Store, cfg: dict, *, dry: bool = False, wecom_state: str = "online",
          before_contacts=None) -> dict:
    """按业务优先级处理 pending + failed，同级按时间正序。

    同一会话每轮只回复一次。Dify 保留合并的消息正文，Agent 留用最新一条。
    每轮最多真正发出 1 条：连发第 2 条会触发企微退回登录页（见 round_baseline）。

    `wecom_state != "online"` 时**一条都不发**，直接返回：
    窗口被隐藏/退回登录页还继续点，就是 11-02 被强退的原因。
    """
    global _last_reply_at, _last_error, _last_block_log, _consecutive_send_failures
    stats = {"sent": 0, "failed": 0, "skipped": 0, "merged": 0, "blocked": 0,
             "unknown": 0, "deferred": 0, "superseded": 0}
    started_at = time.time()
    # 每轮读一次首句记录；drain 是单线程的，一轮内新增的会话就地写回
    greeted = _load_greeted()

    if wecom_state != "online" and not dry:
        left = len(rlog.pending(include_failed=True))
        stats["blocked"] = left
        # 状态不变时每 60 秒提示一次，常驻日志不被刷屏
        if time.time() - _last_block_log > 60:
            _last_block_log = time.time()
            log(
                f"[自检] 企微状态 {wecom_state}（{WECOM_STATE_TEXT.get(wecom_state, '未知')}），"
                f"本轮一条都不发，{left} 条待发保留"
            )
        return stats

    if not dry:
        stats["skipped"] += rlog.skip_superseded_reply_recoveries()
        if cfg.get("_reply_mode_enabled"):
            expired = _hold_expired_replies()
            stats["blocked"] += expired
            if expired:
                log("reply_recovery_age_hold", level="warning", scope="send", count=expired)
    account = _recipient_account(store) if not dry else ""
    snapshot_deferred = _opening_picker_deferred_conversations(account)
    if account:
        _reconcile_unconfirmed_openings(store, cfg, account, greeted)
    head = rlog.pending(limit=1, exclude_conversations=snapshot_deferred) if account else []
    urgent = head and (head[0].get("priority") or rlog.queue_rank(head[0])[1] == 0)
    if account and not urgent:
        before_card = _last_reply_at
        _resume_opening_cards(store, cfg, account)
        if _last_reply_at != before_card:
            return stats
        if cfg.get("_reply_mode_enabled") and _resume_reply_deliveries(store, cfg, account):
            return stats
    managed = bool(_recipient_binding_enabled and account and remote_cfg.recipient_binding_account_active(account))
    bindings = remote_cfg.recipient_bindings(account) if managed else {}
    if managed:
        _refresh_recipient_recoveries(store)
    if not dry and (managed or not _recipient_binding_enabled):
        _recover_missing_direct_names(store, cfg, account, bound=bindings)
    items = rlog.pending(include_failed=True, exclude_conversations=snapshot_deferred)
    if (account and not urgent and cfg.get("_reply_mode_enabled") and all(rlog.is_contact_welcome(x) for x in items)
            and _reply_source_identity()[0] == "agent"
            and (not snapshot_deferred or not rlog.pending(limit=1))):
        now = time.monotonic()
        if now >= vars(store).get("_next_opening_audit", 0):
            store._next_opening_audit = now + 60
            before_opening = _last_reply_at
            _reconcile_opening_gaps(store, cfg, account, greeted)
            if _last_reply_at != before_opening:
                return stats
        _restore_catchup(store, cfg, account)
        items = rlog.pending(include_failed=True, exclude_conversations=snapshot_deferred)
    if not items and snapshot_deferred and desktop_send_ready("health")[0]:
        # A deferred-only queue still observes desktop recovery and starts the retry delay.
        _opening_picker_deferred_conversations(account, desktop_ready=True)
    # 每个会话选一条作为回复目标：优先「有文本」的最新一条。
    # 企业微信在加好友、撤回、系统提示时会插入 type=1011 之类的空文本记录，
    # 它们时间更晚；若只按时间取最新，真正要回的文本就被挤掉，知识库拿到
    # 空字符串直接拒答（实测：Garbo_C 加好友，三条记录里只有第一条有文字）。
    newest: dict[str, dict] = {}
    by_session: dict[str, list[dict]] = {}
    for it in items:
        cid = it["conv_id"]
        if _conv_kind(cid) != "single":
            if not dry:
                rlog.mark_skipped(it["message_id"], cid, "自动接待仅限私聊")
            stats["skipped"] += 1
            continue
        by_session.setdefault(cid, []).append(it)
        cur = newest.get(cid)
        if cur is None or rlog.reply_target_key(it) >= rlog.reply_target_key(cur):
            newest[cid] = it
    # 会话维度的时间跨度：哪个会话最后一条消息是几秒前、最老的一条排了多久。
    # 合并等待和「被更新消息覆盖」都靠它判断，避免为了等消息把队列饿死。
    now_ts = time.time()
    merge_delay = max(0.0, float(cfg.get("merge_delay") or 0))
    merge_max_defer = max(MERGE_MAX_DEFER, merge_delay * 4)
    pending_span: dict[str, dict[str, float]] = {}
    for it in items:
        cid = it["conv_id"]
        stamp = float(it["msg_time"] or 0)
        agg = pending_span.setdefault(cid, {"newest": stamp, "oldest": stamp, "count": 0.0})
        agg["newest"] = max(agg["newest"], stamp)
        agg["oldest"] = min(agg["oldest"], stamp)
        agg["count"] += 1
    if items:
        log(f"[队列] 待回复 {len(items)} 条 / {len(newest)} 个会话，"
            f"merge_delay={merge_delay:.0f}s，上限={merge_max_defer:.0f}s", scope="queue")

    remaining = list(newest.values())
    # 卡死计时只对当前队列有意义：离开队列很久的条目直接丢弃，避免字典无限增长。
    _stale_after = SEND_STALL_SECONDS * 10
    for _key in [k for k, (_, _, last_at) in _send_stall.items() if time.monotonic() - last_at > _stale_after]:
        _send_stall.pop(_key, None)
    # 一轮只发一条：2026-12-09 实测「连续发出第 2 条 → 企微退回登录页」
    # 三次全中（09:21 #739/#740、10:15 #747/#748、13:39 #765/#766），
    # 与 AGENTS.md 记的 11-04 事故同一模式（发 2 条 → 退回登录页）。
    # 所以一轮里**只要真的投递过一条，立刻让出**，其余会话留给下一轮。
    #
    # 判据用「本轮已投递数」而不是 _last_reply_at：后者在按键前就更新，
    # 被收件人核验拦下、根本没按键的轮次也会推进它，用它会让后面本该发的
    # 客户被误判成"已发"而整轮饿死。sent/unknown/failed 三个计数才代表
    # 真的动过企微窗口（unknown = 已回车但回读没确认，failed = 按键后失败）。
    delivered_baseline = 0
    while remaining:
        delivered = stats["sent"] + stats["unknown"] + stats["failed"]
        if delivered > delivered_baseline:
            log(f"[队列] 本轮已投递 1 条，其余 {len(remaining)} 个会话留到下一轮"
                f"（连发第 2 条会触发企微退回登录页）", scope="queue")
            break
        # Yield between complete rounds, never interrupt a desktop action sequence.
        if time.time() - started_at >= max(20.0, float(cfg.get("interval") or 20)):
            break
        if not dry and not desktop_send_ready("health")[0]:
            stats["blocked"] += len(remaining)
            break
        # A recipient omitted from the capped snapshot must not preempt it via priority.
        deferred_openings = snapshot_deferred | _opening_picker_deferred_conversations(account, desktop_ready=True)
        eligible = [row for row in remaining if row["conv_id"] not in deferred_openings]
        if not eligible:
            break
        priorities = {row["conv_id"]: row["priority"] for row in rlog.queue_snapshot(account)["items"]
                      if row["state"] in ("pending", "failed", "generating")
                      and row["conv_id"] not in deferred_openings} if account else {}
        it = min(eligible, key=lambda x: rlog.queue_rank(x, priorities.get(x["conv_id"], 0)))
        if priorities and max(priorities.values()) > priorities.get(it["conv_id"], 0):
            # A newly prioritized contact outside this batch enters the next scan.
            break
        remaining.remove(it)
        if before_contacts and rlog.is_contact_welcome(it) and not priorities.get(it["conv_id"]):
            if before_contacts():
                return stats
            before_contacts = None
            if not desktop_send_ready("health")[0]:
                return stats
        if not dry and cfg.get("_reply_mode_enabled") and not _check_reply_mode(wecom_state):
            break
        mid = it["message_id"]
        cid = it["conv_id"]
        name = str(it["conv_name"] or "").strip()
        trace = it.get("trace_id") or ""
        batch = by_session[cid]
        recovery_step = it.get("last_step")
        reopening = recovery_step == "catchup-after-opening"
        catchup = recovery_step == "catchup-queued"
        if (catchup or reopening) and not _catchup_still_unanswered(store, account, it, after_opening=reopening):
            rlog.mark_held(mid, cid, "补发前无法确认最新来信及出站，保留待核对")
            stats["blocked"] += 1
            continue
        reviewed_opening = recovery_step == "opening-review-queued"
        opening_review = rlog.opening_review(account, cid, mid) if reviewed_opening else None
        reviewed_title_recovery = recovery_step == "reviewed-title-recovery-queued"
        verified_followup = False
        title_recovery = recovery_step == "title-recovery-queued" or reviewed_title_recovery
        recovering = reviewed_title_recovery or recovery_step in ("recovery-queued", "recipient-recovery-queued") or (
            title_recovery and it.get("scene") != "开场"
        )
        # ── 单条卡死上限：一分钟还没发出去就交人工，别把队列堵住 ──────────
        # 只计入已调用发送流程且明确失败的尝试。合并、冷却、配置和桌面等待不计时。
        # 两类不参与：
        #   · 人工核对后的恢复任务——否则会把刚修好的重试又截断；
        #   · recipient-blocked——必须保留这个 last_step，客户加了唯一备注后
        #     才能被自动恢复流程捡回来，而且它们本身几乎不耗时。
        stall_key = (account, cid, str(mid))
        track_stall = (not dry and not catchup and not reopening and recovery_step != "recipient-blocked" and not recovering
                       and not reviewed_opening)
        stall = _send_stall.get(stall_key) if track_stall else None
        if stall is not None:
            elapsed, tries, _ = stall
            if tries >= SEND_STALL_MAX_FAILURES or elapsed >= SEND_STALL_SECONDS:
                _send_stall.pop(stall_key, None)
                rlog.mark_held(mid, cid, SEND_STALLED, it.get("scene"))
                stats["blocked"] += 1
                log("send_stalled", level="warning", scope="queue", conv_id=cid, message_id=mid,
                    attempts=tries, elapsed_send_s=round(elapsed, 1))
                continue
        preview = (it["in_text"] or "").strip()[:20].replace("\n", " ") or f"[type={it['in_type']}]"
        # ── 发送前复核：本条是不是已经被同会话的新消息取代 ──────────────
        # 每轮只合并「取快照那一刻」的待回复。客户连发的两条隔着 20 秒扫描
        # 节拍会各占一轮：先回旧的那条，新消息只能排下一轮，于是出现
        # 「客户已经发了姓名电话，AI 还在追问上一句」。
        # 这里在生成回复之前再看一眼，有更新的就放弃这条，留给下一轮。
        # 恢复类任务（recovery-queued 等）不参与，避免把人工核对流程越过去。
        if not dry and not recovering:
            newer = None
            try:
                newer = rlog.newer_pending(cid, mid, float(it.get("msg_time") or 0))
                # The synthetic add-contact event can follow its actual greeting
                # in the same scan. It must not supersede the customer's text.
                if (newer and not newer.get("in_text") and it.get("in_text")
                        and any(other["message_id"] == newer.get("message_id") and other.get("in_type") == 1011
                                and other["msg_time"] == it["msg_time"] for other in batch)):
                    newer = None
            except Exception as exc:  # noqa: BLE001 查库失败不拦发送
                log("merge_check_failed", level="warning", scope="queue",
                    message_id=mid, exception_type=type(exc).__name__)
            if newer is None:
                # 队列快照里没有更新的，不代表客户没再发。直接读企微库复核：
                # 消息可能在扫描之后才落库，下一次扫描要再等 20 秒。
                try:
                    newer = _pick_newer_inbound(
                        store.messages(cid, limit=8),
                        float(it.get("msg_time") or 0),
                        str(store.self_id() or ""),
                        str(mid),
                    )
                    if newer:
                        log("merge_superseded_wecom", scope="queue", conv_id=cid,
                            message_id=mid, text=preview,
                            newer_message_id=str(newer.get("message_id") or ""),
                            newer_text=str(newer.get("in_text") or "")[:40])
                except Exception as exc:  # noqa: BLE001 读不到就按原样回复
                    log("merge_wecom_check_failed", level="warning", scope="queue",
                        message_id=mid, exception_type=type(exc).__name__)
            if newer:
                span = pending_span.get(cid) or {}
                oldest_age = now_ts - float(span.get("oldest") or 0)
                if oldest_age < merge_max_defer:
                    stats["superseded"] += 1
                    # The newer row may exist only in WeCom until the next scan.
                    # Keep this row pending until its text has been merged.
                    log("merge_superseded", scope="queue", conv_id=cid, message_id=mid,
                        text=preview, newer_message_id=str(newer.get("message_id") or ""),
                        newer_text=str(newer.get("in_text") or "")[:40],
                        gap_s=round(float(newer.get("msg_time") or 0) - float(it.get("msg_time") or 0), 1),
                        oldest_age_s=round(oldest_age, 1))
                    continue

        # ── 合并等待窗口（merge_delay，服务端下发）─────────────────────
        # 客户刚发完最后一句时先别回，等他再补两句一起处理；旧版本这个参数
        # 只映射进 cfg 从来没人读（死参数），等于永远 0 秒。
        if not dry and not recovering and merge_delay > 0:
            span = pending_span.get(cid) or {}
            newest_ts = float(span.get("newest") or 0)
            oldest_age = now_ts - float(span.get("oldest") or 0)
            silent = now_ts - newest_ts
            if newest_ts > 0 and silent < merge_delay and oldest_age < merge_max_defer:
                stats["deferred"] += 1
                log("merge_defer", scope="queue", conv_id=cid, message_id=mid,
                    text=preview, silent_s=round(silent, 1),
                    oldest_age_s=round(oldest_age, 1), merge_delay=merge_delay)
                continue

        agent_medias: list[tuple[str, str]] = []
        dify_plan: list[dict] = []
        faq_media_plan = False
        chat_source = None
        plan_identity = ""

        if is_system_conv(cid, name):
            if not dry:
                rlog.mark_skipped(mid, cid, "系统/官方会话")
            stats["skipped"] += 1
            log(f"跳过 {name or cid}：系统/官方会话")
            continue

        if not dry and not rlog.queue_permitted(cid, mid):
            stats["blocked"] += 1
            continue

        # 人工接管：网页点「接管」后，服务器把它写进 agent_conversations.takeover，
        # 随 /config 下发到这里。命中就整轮不碰这个会话——否则人工和 AI 会同时发言。
        if cid in remote_cfg.takeover_sessions():
            if not dry:
                rlog.mark_skipped(mid, cid, "人工接管中")
            stats["skipped"] += 1
            log(f"跳过 {name or cid}：人工接管中")
            continue

        # 已流失：客户说过「我不去了」（8090 标记 stage=gave_up →
        # recruit_status=disqualified）。按业务要求「只标记、不发消息」——
        # 整轮不碰这个会话，一句都不发，等运营在网页上手动恢复。
        if cid in remote_cfg.abandoned_sessions():
            if not dry:
                rlog.mark_skipped(mid, cid, "客户已流失")
            stats["skipped"] += 1
            log(f"跳过 {name or cid}：客户已流失")
            continue

        if _recipient_binding_enabled and not managed and cid.startswith("S:"):
            stats["blocked"] += 1
            continue
        peer = _recipient_other(account, cid)
        binding = bindings.get(cid)
        local_recipient = bool(not dry and peer and not binding and (managed or not _recipient_binding_enabled))
        recovered_name = not dry and (title_recovery or recovery_step in (
            "name-recovery-queued", "recipient-recovery-queued",
        ))
        search = ""
        unread_recovery = catchup and _misrouted_greeting(it)
        if unread_recovery:
            name = _UNNAMED_CHAT
        elif local_recipient:
            name, search, conflict = _recipient_search_choice(
                store, cid, allow_session=not managed,
                allow_cursor_hint=not _is_contact_welcome(cid, it) and not recovered_name,
            )
            if not name:
                reason = _RECIPIENT_BLOCKED if conflict else _RECIPIENT_ALIAS_MISSING
                if conflict and managed:
                    _queue_recipient_report(account, cid, "conflict")
                if not rlog.mark_recipient_blocked(mid, cid, reason):
                    rlog.mark_held(mid, cid, reason)
                stats["blocked"] += 1
                log("recipient_name_conflict" if conflict else "recipient_search_unaddressable",
                    level="warning", scope="send", conv_id=cid, message_id=mid)
                continue
        elif not dry and _needs_direct_name(cid, name):
            name = _name_from_direct_contact(cid, _direct_contact_names(store)) or name
        if managed and binding and peer:
            name, report = _resolve_recipient(store, cid, binding)
            search = _recipient_search_term(store, peer, name, preserve=True)
            if binding["status"] != "verified" or not search:
                if report and report != binding["status"]:
                    _queue_recipient_report(account, cid, report, binding["remark"])
                if not rlog.mark_recipient_blocked(mid, cid, _RECIPIENT_BLOCKED):
                    rlog.mark_held(mid, cid, _RECIPIENT_BLOCKED)
                stats["blocked"] += 1
                continue
        if not dry and _misrouted_search_held(account, cid, search):
            if not rlog.mark_recipient_blocked(mid, cid, _RECIPIENT_BLOCKED):
                rlog.mark_held(mid, cid, _RECIPIENT_BLOCKED)
            stats["blocked"] += 1
            log("recipient_misrouted_search_held", level="warning", scope="queue", conv_id=cid, message_id=mid)
            continue
        if recovered_name and (not peer or (reviewed_title_recovery and (
                                   name != it["conv_name"] or not match_target(it, cfg["target"])))
                               or not _recovered_name_still_safe(store, account, cid, it, name)):
            rlog.mark_held(mid, cid, "入站或出站记录发生变化，等待核对")
            stats["blocked"] += 1
            continue
        if not name or name == cid:
            if not dry:
                rlog.mark_skipped(mid, cid, "会话没有可搜索的名字")
            stats["skipped"] += 1
            log(f"跳过 {cid}：会话没有可搜索的名字")
            continue

        pending_opening = not dry and rlog.has_unconfirmed_opening(cid)
        opening_recovery = recovery_step == "opening-confirmed"
        guarded_opening_reply = pending_opening or opening_recovery
        confirmed_term = ""
        confirmed_search = ""
        if guarded_opening_reply and _reader_can_reconcile_opening(store, account, cid):
            chosen_binding = bindings.get(cid)
            confirmed_term = (_resolve_recipient(store, cid, chosen_binding)[0] if chosen_binding
                              else _recipient_term_for_send(store, cid, allow_session=not managed,
                                                            allow_short=True))
            if confirmed_term:
                # 2026-12-14：补发开场白也要能用纯表情/单字昵称。旧的长度门槛
                # 会把「😔」判成没有可搜索名，这类开场永远补不出去；唯一性仍由
                # _recipient_search_term 把关，同名/互为子串照样返回空。
                confirmed_search = _recipient_search_term(
                    store, _recipient_other(account, cid), confirmed_term, allow_short=True)
        # 旧的长度门槛仍然生效；只有它拒绝时才看唯一性搜索词（纯表情/单字）。
        if guarded_opening_reply and (not (_opening_recovery_term_safe(confirmed_term)
                                           or confirmed_search)
                                      or not (it.get("in_text") or "").strip()):
            rlog.mark_held(mid, cid, "该会话开场结果待人工核对")
            stats["blocked"] += 1
            continue

        # 新节点流程推进期间是这一轮的唯一出口；最后一个等待节点没有
        # 后继时，本条客户回复直接交给 chat，不能消耗掉后再等客户重说。
        hint = str(it.get("dify_turn") or _inbound_hint(it))
        if len(batch) > 1:
            lines = [str(item.get("dify_turn") or _inbound_hint(item)) for item in batch]
            hint = "\n".join(filter(None, lines))[-2000:]
            if not dry:
                rlog.merge_reply_turn(cid, mid, [item["message_id"] for item in batch if item is not it], hint)
            stats["merged"] += len(batch) - 1
        flow_state = _flow_store() if not dry else None
        flow_row = flow_state.get(cid) if flow_state is not None else None
        alternate_cid = (f"S:{peer}_{account}" if cid == f"S:{account}_{peer}"
                         else f"S:{account}_{peer}") if peer else cid
        opening_outbox = (bool(flow_state.outbox(cid) or
                               (alternate_cid != cid and flow_state.outbox(alternate_cid)))
                          if flow_row is not None and flow_row.get("last_error") in (
                              _RECIPIENT_BLOCKED, _UNSTARTED_OPENING_RECIPIENT_BLOCKED) else False)
        # A later inbound can replace the original trigger, provided the first
        # step was never claimed and no one replied since that original turn.
        if (flow_row is not None and flow_row.get("phase") == "held"
                and flow_row.get("last_error") == _UNSTARTED_OPENING_RECIPIENT_BLOCKED
                and str(mid) != flow_row.get("last_inbound_id")
                and float(it.get("msg_time") or 0) > float(flow_row.get("last_inbound_at") or 0)
                and float(flow_row.get("last_inbound_at") or 0) > 0
                and not opening_outbox):
            outbound = _missing_name_recovery_history(store, account, cid, it)
            if outbound is not None and outbound < float(flow_row["last_inbound_at"]):
                flow_state.update(cid, last_inbound_id=str(mid), last_inbound_at=float(it["msg_time"]))
                flow_row = flow_state.get(cid)
        # A recipient check can stop the first flow before any step is claimed.
        # Its original inbound remains the trigger when the recipient recovers.
        interrupted_first_flow = bool(
            flow_row is not None and flow_row.get("phase") == "held"
            and flow_row.get("last_error") == _UNSTARTED_OPENING_RECIPIENT_BLOCKED
            and str(mid) == flow_row.get("last_inbound_id")
        )
        if interrupted_first_flow and not recovered_name:
            if opening_outbox or not rlog.mark_recipient_blocked(mid, cid, _RECIPIENT_BLOCKED):
                rlog.mark_held(mid, cid, "开场状态待核对", "开场")
            stats["blocked"] += 1
            continue
        blocked_first_flow = bool(
            recovered_name and recovery_step in ("name-recovery-queued", "recipient-recovery-queued")
            and flow_row is not None and str(mid) == flow_row.get("last_inbound_id")
            and ((flow_row.get("phase") == "idle" and flow_row.get("last_error") == _RECIPIENT_BLOCKED)
                 or interrupted_first_flow)
        )
        retry_unstarted_flow = blocked_first_flow and not opening_outbox
        if blocked_first_flow and not retry_unstarted_flow:
            rlog.mark_held(mid, cid, "开场已有发送记录，请核对后恢复", "开场")
            stats["blocked"] += 1
            continue
        if (recovering or reviewed_opening) and flow_row is not None and not retry_unstarted_flow and flow_row.get("phase") not in ("expired", "followup_sent", "replied"):
            rlog.mark_held(mid, cid, "此会话有未完成的节点流程，请核对节点后人工处理")
            stats["blocked"] += 1
            continue
        if reviewed_opening and not _reviewed_opening_ready(store, account, cid, it, opening_review):
            rlog.mark_held(mid, cid, "核对恢复时来信、出站或桌面数据已变化，请重新核对", "开场")
            stats["blocked"] += 1
            continue
        try:
            flow = _flow_for_row(flow_row, _load_flow())
        except FlowConfigUnavailable as exc:
            if time.time() - _last_block_log > 60:
                _last_block_log = time.time()
                log(f"[流程] {exc}", level="warning")
            stats["blocked"] += 1
            continue
        if flow_row is not None and flow is None:
            try:
                snapshot = json.loads(flow_row.get("snapshot_json") or "{}")
            except (TypeError, ValueError):
                snapshot = {}
            if isinstance(snapshot, dict) and snapshot.get("nodes") and _is_prior_flow(snapshot):
                if str(mid) == flow_row.get("last_inbound_id"):
                    rlog.mark_skipped(mid, cid, "旧流程已处理该触发消息")
                    stats["skipped"] += 1
                    continue
                if flow_row.get("phase") in ("running", "awaiting", "followup_due"):
                    flow_state.set_phase(cid, "held", error="模式切换，保留旧流程待核对")
                # Keep the durable snapshot, but allow a new input from this
                # contact through the current provider's regular conversation.
                flow_row = {**flow_row, "phase": "expired"}
        if flow_row is not None and not retry_unstarted_flow and (flow_row.get("phase") == "held" or
                (flow is None and flow_row.get("phase") in ("running", "awaiting", "followup_due"))):
            flow_state.set_phase(cid, "held", error=str(flow_row.get("last_error") or "流程快照缺失"))
            rlog.mark_held(mid, cid, "流程待人工核对")
            stats["blocked"] += 1
            continue
        if flow_row is not None and not retry_unstarted_flow and flow_row.get("phase") != "running" and str(mid) == flow_row.get("last_inbound_id"):
            rlog.mark_skipped(mid, cid, "此入站消息已经推进过流程，重启后不重复消费")
            stats["skipped"] += 1
            continue
        # Old contacts stay in free conversation after the upgrade.
        first_contact = (not guarded_opening_reply and flow_row is None and not dry and not recovering
                         and _opening_needed(cid, greeted))
        opening = None
        if (not guarded_opening_reply and not dry and not recovering and flow is None
                and flow_row is None and _brain is not None and _reader_can_reconcile_opening(store, account, cid)
                and (first_contact or not rlog.opening_texts(cid))):
            opening = deepcopy(_brain.opening())
            expected = _first_opening_text(opening)
            if expected:
                history = _opening_history(store, account, cid)
                matches = _opening_text_match(history or [], expected)
                if matches:
                    _record_historical_opening(cid, greeted, opening, history, matches[-1], mid, float(cfg["cooldown"]))
                    first_contact = False
                elif first_contact and (history is None or len(history) >= 500):
                    first_contact = str(mid).startswith("contact-added:") and history is None
                elif first_contact and _already_invited(cid, opening, history):
                    opening["items"] = opening["items"][:2]
        if unread_recovery:
            if opening and opening.get("pending"):
                stats["blocked"] += 1
                continue
            current_body = _normalize_outbound_text(_first_opening_text(opening))
            if (not first_contact or flow is not None or _recipient_binding_enabled or not current_body
                    or current_body != _normalize_outbound_text(it["reply_text"] or "")
                    or _missing_name_recovery_history(store, account, cid, it) != 0):
                rlog.mark_held(mid, cid, "原开场、会话记录或接待配置已变化，暂停错发补回", "开场")
                stats["blocked"] += 1
                continue
        if catchup and first_contact and not _catchup_still_unanswered(store, account, it):
            rlog.mark_held(mid, cid, "开始补回开场前无法确认最新来信及出站")
            stats["blocked"] += 1
            continue
        if flow is not None and not dry and not guarded_opening_reply and flow_state is not None and (
            (flow_row is None and first_contact) or
            (flow_row is not None and flow_row.get("phase") in ("idle", "running", "awaiting", "followup_due", "held"))
        ):
            if flow_row is None or flow_row.get("phase") == "idle" or retry_unstarted_flow:
                entry = _flow_node(flow, str(flow.get("entry_key") or "")) or (flow.get("nodes") or [None])[0]
                if entry is not None:
                    if recovered_name and not _recovered_name_still_safe(store, account, cid, it, name):
                        rlog.mark_held(mid, cid, "入站或出站记录发生变化，等待核对")
                        stats["blocked"] += 1
                        continue
                    flow_source = _reply_source_identity()

                    def first_dispatch_current():
                        if (cid in remote_cfg.takeover_sessions() or cid in remote_cfg.abandoned_sessions()
                                or _reply_source_identity() != flow_source):
                            return False
                        if recovered_name and not _recovered_name_still_safe(store, account, cid, it, name):
                            return False
                        return not catchup or _catchup_still_unanswered(store, account, it)

                    first_dispatch = first_dispatch_current if (recovered_name or catchup) else None

                    def prepare_entry():
                        flow_state.upsert(cid, device_code=resolve_device_code(cfg), position_id=int(flow.get("position_id") or 0),
                                          flow_version=int(flow.get("version") or 0), node_key=str(entry.get("node_key")),
                                          phase="running", conv_name=name, snapshot_json=json.dumps(flow, ensure_ascii=False),
                                          last_error=_RECOVERED_FLOW_FIRST_DISPATCH if first_dispatch else "")
                        flow_state.update(cid, last_inbound_at=float(it["msg_time"] or 0), last_inbound_id=str(mid))
                    result = _run_queued_flow(store, cfg, cid, name, flow, mid, prepare=prepare_entry,
                                              node_key=str(entry.get("node_key")), step_index=0, hint=hint,
                                              first_dispatch_guard=first_dispatch, initial_entry=True)
                    if result == "queue-paused":
                        stats["blocked"] += 1
                        continue
                    if result == "recovery-veto":
                        flow_state.set_phase(cid, "expired", error=_RECOVERY_ROUND_CHANGED)
                        rlog.mark_held(mid, cid, _RECOVERY_ROUND_CHANGED, "开场")
                        stats["blocked"] += 1
                        continue
                    if result == "recipient-held":
                        if not flow_state.outbox(cid) and rlog.mark_recipient_blocked(mid, cid, _RECIPIENT_BLOCKED):
                            flow_state.set_phase(cid, "idle", error=_RECIPIENT_BLOCKED)
                        else:
                            rlog.mark_held(mid, cid, _RECIPIENT_BLOCKED, "开场")
                        stats["blocked"] += 1
                        continue
                    rlog.mark_skipped(mid, cid, "节点流程启动，首次消息不再同轮调用 chat")
                    stats["skipped"] += 1
                    if result == "held":
                        break  # do not expand a wrong-target failure to another contact
                    continue
            elif flow_row.get("phase") == "running":
                if flow_row.get("last_error") == _RECOVERED_FLOW_FIRST_DISPATCH:
                    flow_state.set_phase(cid, "held", error=_RECOVERED_FLOW_FIRST_DISPATCH)
                    rlog.mark_held(mid, cid, _RECOVERED_FLOW_FIRST_DISPATCH, "开场")
                    stats["blocked"] += 1
                    continue
                if cfg.get("_reply_mode_enabled") and _flow_recovery_expired(flow_row, time.time()):
                    flow_state.set_phase(cid, "held", error="流程已超过自动恢复时限，请人工核对")
                    rlog.mark_held(mid, cid, "旧流程需要人工核对")
                    stats["blocked"] += 1
                    continue
                result = _run_queued_flow(store, cfg, cid, name, flow, mid, node_key=str(flow_row.get("node_key")), step_index=int(flow_row.get("step_index") or 0), hint=hint)
                if result == "queue-paused":
                    stats["blocked"] += 1
                    continue
                if result == "recipient-held":
                    stats["blocked"] += 1
                    continue
                # Keep the new inbound pending; only the interrupted output ran.
                if str(mid) == flow_row.get("last_inbound_id"):
                    rlog.mark_skipped(mid, cid, "恢复已消费入站触发的流程，不重复推进")
                if result == "held":
                    break
                continue
            elif flow_row.get("phase") in ("awaiting", "followup_due"):
                if not hint:
                    rlog.mark_skipped(mid, cid, "空系统事件不推进等待节点")
                    stats["skipped"] += 1
                    continue
                current = _flow_node(flow, str(flow_row.get("node_key")))
                nxt = _flow_next(flow, str(flow_row.get("node_key")), "reply", hint)
                if current is not None and nxt is not None:
                    def prepare_next():
                        flow_state.update(cid, last_inbound_at=float(it["msg_time"] or 0), last_inbound_id=str(mid))
                        flow_state.set_phase(cid, "replied")
                        flow_state.set_step(cid, str(nxt.get("node_key")), 0)
                    result = _run_queued_flow(store, cfg, cid, name, flow, mid, prepare=prepare_next,
                                              node_key=str(nxt.get("node_key")), step_index=0, hint=hint)
                    if result == "queue-paused":
                        stats["blocked"] += 1
                        continue
                    if result == "recipient-held":
                        rlog.mark_held(mid, cid, _RECIPIENT_BLOCKED)
                        stats["blocked"] += 1
                        continue
                    rlog.mark_skipped(mid, cid, "客户回复推进节点，跳过 chat")
                    stats["skipped"] += 1
                    if result == "held":
                        break
                    continue
                flow_state.set_phase(cid, "replied")
                # No next node: keep this inbound available for the normal AI
                # path below. Its ledger result, rather than flow advancement,
                # records whether the reply was actually answered.
            else:  # held：只保留给人工，不自动推进
                rlog.mark_held(mid, cid, "流程发送失败，待人工处理")
                stats["skipped"] += 1
                continue

        if flow_row is not None:
            # Never fall through to the legacy opening after a completed flow.
            greeted.add(cid)
            _save_greeted(greeted)
            if not dry and flow_state is not None:
                flow_state.update(cid, last_inbound_at=float(it["msg_time"] or 0))
                if flow_row.get("phase") == "followup_sent":
                    flow_state.set_phase(cid, "replied")

        agent_trace_id = ""
        opening_claimed = False
        if _brain is not None:
            agent_medias: list[tuple[str, str]] = []
            # 客户问定位时服务端会带一张位置卡（坐标+地址+名称），文本发完再补发。
            agent_card: dict | None = None
            res = {"ok": False, "detail": "Agent 未初始化"}
            try:
                # ── 开场：新会话按序播一遍 ────────────────────────────
                # 只在「该会话第一次出现消息」时拉开场清单。为什么不靠 hint：
                # 加好友会插入 type=1011 的空文本记录，首句常常没有文本；
                # 所以"是否首次"用会话维度判断（与旧 greet 同一思路）。
                # 每条都上报回执。文本未确认时停止开场和本轮发送。
                if first_contact:
                    ores = opening if opening is not None else deepcopy(_brain.opening())
                    if ores.get("blocked"):
                        raise RuntimeError("设备开场鉴权失效，暂停自动发送")
                    if ores.get("pending"):
                        # A background first fetch may still be running. Keep
                        # this inbound pending so the next loop can welcome it
                        # after the configuration arrives; no chat fallback.
                        stats["blocked"] += 1
                        log("[开场] 配置尚未同步成功，保留待发，下轮检查", scope="flow")
                        continue
                    if ores.get("ok") and ores.get("items"):
                        sent_items = 0
                        opening_uncertain = False
                        recipient_held = False
                        opening_deferred = False
                        opening_source = _reply_source_identity()
                        opening_target_verified = False
                        opening_text_id = ""
                        opening_frame = None
                        opening_version = str(ores.get("version") or "")

                        def stage_following_cards(index: int, delay: float) -> None:
                            if not opening_version or not opening_text_id:
                                return
                            due = _opening_card_due(time.time(), delay, float(cfg["cooldown"]))
                            for after in ores["items"][index + 1:]:
                                kind = after.get("kind")
                                if kind == "location":
                                    if _location_value(after.get("location")):
                                        rlog.stage_opening_card(cid, int(after["seq"]), opening_version,
                                                                opening_text_id, due, trigger_id=mid)
                                elif (kind == "text" and str(after.get("content") or "").strip()
                                      or kind in ("image", "video") and after.get("media_name")):
                                    break

                        def _finish_opening_on_media_failure(detail_m: str) -> None:
                            """媒体没确认时只记日志，收尾交给 for 循环之后的统一逻辑。

                            开场配的是「招聘要求 → 薪资班次 → 视频」，视频粘贴后企微要
                            上传转码，回读库常常超时。原来只要媒体没确认就把整条开场标
                            unknown，`has_unconfirmed_opening()` 随即把这个会话锁死，
                            客户后面问什么都不回（实测青冥「包吃包住吗」被 held）。
                            文本已经用哨兵法确认过落点，说明会话选对了、消息也发出去了，
                            媒体没确认不该否定整轮。

                            注意：这里**不做** greeted 登记和 mark_skipped——那两件事
                            由循环之后的统一收尾负责，否则会跳过「继续回复客户正文」。
                            """
                            log(f"[开场] {name} 文本已确认 {sent_items} 条，媒体未确认：{detail_m}",
                                level="warning", scope="send", message_id=mid, trace_id=trace)
                        for index, item in enumerate(ores["items"]):
                            backoff = 1 + min(_consecutive_send_failures, 3)
                            wait = cfg["cooldown"] * backoff - (time.time() - _last_reply_at)
                            if wait > 0:
                                time.sleep(wait)
                            reason = _sequence_block_reason(cid, cfg, opening_source, store, name)
                            if reason:
                                if sent_items:
                                    rlog.mark_unknown(mid, cid, reason, "开场", partial=True)
                                elif reason == _RECIPIENT_BLOCKED and not reviewed_opening:
                                    if not rlog.mark_recipient_blocked(mid, cid, reason):
                                        rlog.mark_held(mid, cid, reason, "开场")
                                else:
                                    rlog.mark_held(mid, cid, reason, "开场")
                                stats["blocked"] += 1
                                if reason == _RECIPIENT_BLOCKED and desktop_send_ready("health")[0]:
                                    recipient_held = True
                                    break
                                return stats
                            seq, kind = int(item["seq"]), str(item["kind"])
                            fake_id = f"opening:{cid}:{seq}"
                            if kind == "text" and (item["content"] or "").strip():
                                if not opening_claimed:
                                    if not desktop_send_ready("health")[0]:
                                        stats["blocked"] += 1 + len(remaining)
                                        return stats
                                    if recovered_name and not _recovered_name_still_safe(store, account, cid, it, name):
                                        rlog.mark_held(mid, cid, "入站或出站记录发生变化，等待核对")
                                        stats["blocked"] += 1
                                        recipient_held = True
                                        break
                                    if not rlog.begin_reply_attempt(mid, cid, "开场"):
                                        stats["blocked"] += 1
                                        return stats
                                    opening_claimed = True
                                _last_reply_at = time.time()
                                opening_evidence = {}
                                status, detail, outgoing_id = _send_text(
                                    store, name, cid, item["content"], route="opening",
                                    log_fn=lambda s: log(f"    {s}"), part=seq,
                                    message_id=mid, trace_id=trace,
                                    evidence=opening_evidence,
                                    recovery_dispatch=bool(recovered_name or catchup),
                                    unread_only=unread_recovery and not sent_items,
                                    capture_recipient=bool(opening_version and any(
                                        after.get("kind") == "location" for after in ores["items"][index + 1:])),
                                    dispatch_guard=(lambda: _reviewed_opening_ready(store, account, cid, it, opening_review))
                                    if reviewed_opening and not sent_items else (
                                        lambda: _catchup_still_unanswered(store, account, it)
                                    ) if catchup and not sent_items else (
                                        lambda: _recovered_name_still_safe(store, account, cid, it, name)
                                    ) if recovered_name and not sent_items else None,
                                )
                                if status == "sent":
                                    _send_stall.pop(stall_key, None)
                                    opening_target_verified = True
                                    opening_text_id = outgoing_id
                                    opening_frame = opening_evidence.get("confirmed_card_frame")
                                    cards = _opening_card_entries(ores, index, float(cfg["cooldown"]))
                                    if outgoing_id:
                                        rlog.record_opening_evidence(cid, outgoing_id, mid, seq, str(item["content"]), cards)
                                    _last_error, _consecutive_send_failures = "", 0
                                    opening_trace = _brain.log_receipt(cid, seq, kind, "sent")
                                    _brain.log_delivery(opening_trace, "sent", session_key=cid,
                                                        detail=detail, message_id=outgoing_id)
                                    sent_items += 1
                                    log(f"    [开场 {seq}/{len(ores['items'])}] 已发送", scope="send")
                                    # This is the configured orchestration gap,
                                    # separate from the sender's guarded input timing.
                                    time.sleep(max(0.0, float(item.get("delay_ms", 2000)) / 1000.0))
                                else:
                                    if (status != "blocked" and not _is_target_miss(detail)
                                            and "企微库未确认目标会话" not in detail):
                                        _consecutive_send_failures += 1
                                    _last_error = detail[:200]
                                    if status == "unknown" or sent_items or opening_uncertain:
                                        reason = f"开场第 {seq} 项未完成，已有 {sent_items} 项执行成功：{detail}"
                                        rlog.mark_unknown(mid, cid, reason, "开场", str(item["content"]),
                                                          partial=bool(sent_items))
                                        stats["unknown"] += 1
                                        log("wecom_send_hold", level="warning", scope="send", route="opening",
                                            message_id=mid, trace_id=trace, part=seq, completed_items=sent_items)
                                    elif status == "blocked" and opening_evidence.get("deferred") and (
                                            not reviewed_opening or opening_evidence["deferred"] == "desktop"):
                                        rlog.defer_reply_attempt(mid, cid, recovery_step)
                                        stats["deferred"] += 1
                                        if account and opening_evidence.get("opening_picker_before_search_paste"):
                                            _opening_picker_retry[account, cid] = None
                                            opening_deferred = True
                                            log("opening_picker_recipient_deferred", level="warning", scope="queue",
                                                conv_id=cid, message_id=mid)
                                            break
                                        return stats
                                    elif status == "blocked" and not reviewed_opening:
                                        if detail in (_RECIPIENT_ALIAS_MISSING, _RECIPIENT_BLOCKED):
                                            hold_reason = _recipient_hold_reason(opening_evidence, detail)
                                            if not opening_evidence.get("unsent") or not rlog.mark_recipient_blocked(
                                                    mid, cid, hold_reason, reserved_unsent=True):
                                                rlog.mark_held(mid, cid, detail, "开场")
                                        else:
                                            rlog.mark_failed(mid, cid, detail, "开场")
                                        stats["blocked"] += 1
                                    else:
                                        rlog.mark_held(mid, cid, "开场发送失败，暂停本轮，待人工核对", "开场")
                                        stats["blocked"] += 1
                                    # A single recipient failure is not an account-wide stop.
                                    _brain.log_receipt(cid, seq, kind, "failed", _last_error)
                                    if status == "blocked" and detail in (_RECIPIENT_BLOCKED, _RECIPIENT_ALIAS_MISSING):
                                        if not desktop_send_ready("health")[0]:
                                            return stats
                                        recipient_held = True
                                        break
                                    return stats
                            elif kind in ("image", "video") and (item["media_name"] or "").strip():
                                if not opening_target_verified:
                                    detail_m = "媒体开场前必须先有本轮已验证落点的文字，未执行媒体发送"
                                    rlog.mark_held(mid, cid, detail_m, "开场")
                                    _brain.log_receipt(cid, seq, kind, "failed", detail_m)
                                    stats["blocked"] += 1
                                    return stats
                                # 真实发送媒体：先检索本地 media 目录（约束 3：本地有
                                # 就不再下载），缺了再从 4222 媒体库拉（bridge 通道，
                                # 设备令牌鉴权）。粘贴用上游原有 paste_media，不新增动作。
                                ok_pre, pre_detail = media_fetch.ensure_media(
                                    item["media_name"],
                                    "视频" if kind == "video" else "图片",
                                    base_url=(cfg.get("bridge_server") or "").strip(),
                                    token=(cfg.get("bridge_token") or "").strip(),
                                    log=lambda s: log(f"    {s}"),
                                )
                                log(f"    [媒体] {item['media_name']} 预取：{pre_detail}")
                                reason = _sequence_block_reason(cid, cfg, opening_source, store, name)
                                if not ok_pre or reason:
                                    detail_m = reason or f"开场媒体预取失败：{pre_detail}"
                                    _brain.log_receipt(cid, seq, kind, "failed", detail_m)
                                    if sent_items:
                                        _finish_opening_on_media_failure(detail_m)
                                        break
                                    rlog.mark_unknown(mid, cid, detail_m, "开场")
                                    stats["unknown"] += 1
                                    return stats
                                if not opening_claimed:
                                    if not rlog.begin_reply_attempt(mid, cid, "开场"):
                                        stats["blocked"] += 1
                                        return stats
                                    opening_claimed = True
                                _last_reply_at = time.time()
                                media_status, detail_m = _send_agent_media(
                                    store, cid, item["media_name"], kind, lambda s: log(f"    {s}"), route="opening",
                                )
                                if media_status == "blocked":
                                    _last_error = detail_m[:200]
                                    _brain.log_receipt(cid, seq, kind, "failed", detail_m)
                                    if sent_items:
                                        _finish_opening_on_media_failure(detail_m)
                                        break
                                    elif opening_uncertain:
                                        rlog.mark_unknown(mid, cid, detail_m, "开场")
                                        stats["unknown"] += 1
                                    else:
                                        rlog.mark_failed(mid, cid, detail_m, "开场")
                                        stats["blocked"] += 1
                                    return stats
                                if media_status == "sent":
                                    stage_following_cards(index, float(item.get("delay_ms", 2000)) / 1000.0)
                                    rlog.mark_sent(fake_id, cid, f"开场-{kind}", f"{kind}:{item['media_name']}")
                                    opening_trace = _brain.log_receipt(cid, seq, kind, "sent")
                                    _brain.log_delivery(opening_trace, "sent", session_key=cid,
                                                        detail=f"{kind}:{item['media_name']}")
                                    sent_items += 1
                                    log(f"    [开场 {seq}] {kind}:{item['media_name']} 已发送", scope="send")
                                    time.sleep(max(0.0, float(item.get("delay_ms", 2000)) / 1000.0))
                                else:
                                    opening_uncertain = True
                                    rlog.mark_failed(fake_id, cid, f"{kind} 发送失败：{detail_m}", "开场-媒体")
                                    opening_trace = _brain.log_receipt(cid, seq, kind, "failed", detail_m)
                                    _brain.log_delivery(opening_trace, "failed", session_key=cid, detail=detail_m)
                                    log(f"    [开场 {seq}] {kind}:{item['media_name']} 发送失败：{detail_m}", level="warning")
                                    if sent_items:
                                        _finish_opening_on_media_failure(detail_m)
                                        break
                                    rlog.mark_unknown(mid, cid, detail_m, "开场")
                                    stats["unknown"] += 1
                                    return stats
                            elif kind == "location":
                                # 开场最后一条发原生位置卡（2026-11-25）：客户一进来
                                # 就拿到能点开导航的地址，不用等问「发个定位」。
                                if not opening_target_verified:
                                    detail_c = "位置卡开场前必须先有本轮已验证落点的文字，未执行发卡"
                                    rlog.mark_held(mid, cid, detail_c, "开场")
                                    _brain.log_receipt(cid, seq, kind, "failed", detail_c)
                                    stats["blocked"] += 1
                                    return stats
                                card = _location_value(item.get("location"))
                                if not card or not opening_version or not opening_text_id:
                                    _brain.log_receipt(cid, seq, kind, "failed", "位置卡缺少有效配置或招聘文字回执")
                                    continue
                                rlog.stage_opening_card(cid, seq, opening_version, opening_text_id,
                                                        time.time() + 60, trigger_id=mid)
                                card_status = _attempt_opening_card(
                                    store, cid, seq, opening_version, opening_text_id, card,
                                    *_opening_card_guard(store, cid, account, opening_source, opening_version, seq, opening_frame),
                                    confirmed_frame=opening_frame,
                                )
                                if card_status == "sent":
                                    stage_following_cards(index, float(item.get("delay_ms", 2000)) / 1000.0)
                                    sent_items += 1
                                    log(f"    [开场 {seq}/{len(ores['items'])}] 位置卡已发送", scope="send")
                                    time.sleep(max(0.0, float(item.get("delay_ms", 2000)) / 1000.0))
                                else:
                                    log("opening_location_incomplete", level="warning", scope="send", conv_id=cid,
                                        part=seq, outcome=card_status)
                                    break
                            else:
                                # 空内容/未知类型：跳过并上报
                                rlog.mark_skipped(fake_id, cid, f"开场项类型 {kind} 无内容")
                                opening_trace = _brain.log_receipt(cid, seq, kind, "skipped", "无内容")
                                _brain.log_delivery(opening_trace, "skipped", session_key=cid, detail="无内容")
                        if recipient_held or opening_deferred:
                            continue
                        greeted.add(cid)
                        _save_greeted(greeted)
                        log(f"[开场] {name} 播完 {sent_items}/{len(ores['items'])} 条文本，之后进入 Agent 对话")
                        if not (hint or "").strip():
                            # 加好友系统消息（type=1011 等）没有正文，播完开场就收尾
                            rlog.mark_skipped(mid, cid, "首次接触只播开场，无正文不调用 chat")
                            stats["skipped"] += 1
                            continue
                        # Opening receipts cover the welcome, not a question on the same inbound.
                        if _opening_needs_answer(hint):
                            log("opening_continue_question", scope="flow", message_id=mid)
                            if not dry and not rlog.reopen_for_reply(mid, cid, catchup=catchup):
                                log("[开场] 复位待回复失败，本条转人工核对",
                                    level="warning", scope="flow", message_id=mid)
                                stats["blocked"] += 1
                                continue
                            # 开场已落库并记过 greeted，这里复位成普通回复；
                            # 后续异常按 Agent 回复记，不再按开场记。
                            opening_claimed = False
                            reopening = catchup
                        else:
                            if not dry:
                                rlog.mark_skipped(mid, cid, "开场已播完，等客户下一条")
                            stats["skipped"] += 1
                            log(f"[开场] {name} 开场已播完，等客户下一条", scope="send", message_id=mid)
                            continue
                    else:
                        log(f"    [开场] 没取到清单（{ores.get('detail')}），直接进对话")
                # 默认值：非 Agent 模式（pick_reply）不会填这几个变量，但后面的
                # 媒体/位置卡补发是无条件读的，先兜住再覆盖。
                agent_medias: list = []
                agent_card = None
                dify_plan: list = []
                faq_media_plan = False
                if not hint and it.get("in_type") == 38 and not dry:
                    chat_source = _reply_source_identity()
                    res = {"ok": True, "reply": "收到你的消息了，方便用文字告诉我你想了解什么吗？",
                           "scene": "Agent"}
                elif not hint and not dry:
                    res = {"ok": False, "detail": f"消息没有文本（type={it['in_type']}）"}
                elif hint:
                    # 会话记忆在服务端：只报 session_key（会话 id）+ 这句话。
                    # 服务端自己持有全量上下文（含开场序列），客户端不传历史。
                    span = pending_span.get(cid) or {}
                    log("reply_round", scope="queue", conv_id=cid, message_id=mid,
                        text=preview, pending=int(span.get("count") or 0),
                        silent_s=round(now_ts - float(span.get("newest") or 0), 1))
                    chat_kwargs = {"turn_id": str(mid)}
                    chat_source = _reply_source_identity()
                    if (not dry and cfg.get("_reply_mode_enabled") and chat_source[0] == "agent"
                            and not guarded_opening_reply and not reviewed_title_recovery):
                        chat_kwargs["durable_appointment_delivery"] = True
                    plan_identity = _reply_plan_identity(cfg, hint, account)
                    if not dry and not rlog.queue_generating(cid, mid):
                        stats["blocked"] += 1
                        continue
                    try:
                        res = None
                        if plan_identity and not dry:
                            if reviewed_title_recovery and managed:
                                res = _reviewed_followup_plan(store, account, it, plan_identity, search)
                                verified_followup = res is not None
                            if res is None:
                                res = rlog.load_reply_plan(cid, mid, plan_identity)
                        if res is None:
                            sent_summary = _flow_summary(cid) if flow is not None else (rlog.opening_texts(cid) or None)
                            res = _brain.chat(hint, cid, sent_summary=sent_summary, **chat_kwargs)
                    finally:
                        rlog.queue_generated(cid)
                    agent_trace_id = str(res.get("trace_id") or "")
                    agent_medias = res.get("medias") or []
                    agent_card = res.get("location_card") or None
                    dify_plan = res.get("plan") or []
                    faq_media_plan = res.get("faq_media") is True
                if res.get("code") == "reply_mode_pending":
                    stats["blocked"] += 1
                    if res.get("detail") == "appointment_inbound_pending":
                        continue  # Only this chat is waiting for the device's inbound sync.
                    break  # The server generated no reply. Keep the inbound pending.
                if res.get("skip"):
                    if not dry:
                        rlog.mark_skipped(mid, cid, res.get("detail") or "流程已结束")
                    stats["skipped"] += 1
                    log(f"    [flow] {res.get('detail') or '流程已结束，不再回复'}",
                        scope="flow", message_id=mid, trace_id=trace)
                    continue
                text = res.get("reply")
                if not res.get("ok") or not isinstance(text, str) or not text.strip():
                    # brain 返回的可能只有 parts（新接口形状），取第一条当 text
                    fallback_parts = [str(p).strip() for p in (res.get("parts") or []) if str(p).strip()]
                    if res.get("ok") and fallback_parts:
                        text = fallback_parts[0]
                    else:
                        raise ValueError(res.get("detail") or "Agent 返回空回复")
                text, scene = text.strip(), res.get("scene") or "Agent"
                # Agent 可能返回多条文本（先答问题再推进），逐条分开发
                raw_parts = res.get("parts") or []
                parts = [str(p).strip() for p in raw_parts if str(p).strip()]
                if len(parts) < 2:
                    parts = [text]
                if plan_identity and not dry:
                    rlog.save_reply_plan(cid, mid, plan_identity, res)
                log(f"    [brain] {res.get('detail', '')}",
                    scope="flow", message_id=mid, trace_id=trace)
            except Exception as exc:  # noqa: BLE001
                if opening_claimed:
                    _last_error = f"开场发送流程异常（{type(exc).__name__}），请核对实际落点"
                    rlog.mark_unknown(mid, cid, _last_error, "开场", partial=bool(sent_items))
                    _consecutive_send_failures += 1
                    stats["unknown"] += 1
                    log(_last_error, level="warning", scope="send", message_id=mid, trace_id=trace)
                    return stats
                reason = f"Agent 暂停，待人工处理：{type(exc).__name__}: {exc}"
                if not dry:
                    rlog.mark_held(mid, cid, reason)
                    _last_error = reason[:200]
                stats["blocked"] += 1
                log(f"    [brain] {reason}", level="warning",
                    scope="flow", message_id=mid, trace_id=trace)
                continue
        else:
            text, scene = pick_reply(cid, cfg)
            parts = [text]

        if reviewed_title_recovery:
            point = _location_value(agent_card) if agent_card else None
            body = parts[0] if len(parts) == 1 else ""
            try:
                plain_text = bool(body) and not (dify_plan or agent_medias or core_send.split_media_marks(body)[1])
                if agent_card:
                    plain_text = bool(plain_text and point and cfg.get("_reply_mode_enabled") and plan_identity
                                      and chat_source and chat_source[0] == "agent" and not guarded_opening_reply
                                      and str(mid).isdigit() and not dry
                                      and not core_send.split_media_marks(point["name"] + point["address"])[1])
            except Exception:
                plain_text = False
            if not plain_text or (agent_card and not point):
                detail = rlog.REVIEWED_TITLE_SHAPE_HOLD
                rlog.mark_held(mid, cid, detail, scene)
                if _brain is not None:
                    _brain.log_delivery(agent_trace_id, "failed", session_key=cid, detail=detail)
                stats["blocked"] += 1
                continue
            text = body
            parts = [text]

        if (not dry and cfg.get("_reply_mode_enabled") and plan_identity and chat_source and chat_source[0] == "agent"
                and not guarded_opening_reply and (not reviewed_title_recovery or agent_card)):
            delivery_parts = _reply_delivery_parts(parts, agent_card, agent_medias, dify_plan,
                                                   appointment_confirmation=res.get("appointment_confirmation") is True)
            if delivery_parts and _recipient_other(account, cid) and str(mid).isdigit():
                if reviewed_title_recovery:
                    for part in delivery_parts:
                        part["reviewed_title_requested_at"] = it["reviewed_title_requested_at"]
                if rlog.stage_reply_delivery(account, cid, mid, plan_identity, agent_trace_id, scene, delivery_parts):
                    if _resume_reply_deliveries(store, cfg, account, current_turn=(cid, str(mid))):
                        return stats
                    stats["deferred"] += 1
                else:
                    stats["blocked"] += 1
                continue

        # 冷却按“距上次企微键鼠操作”计算，与成败无关（见 _consecutive_send_failures
        # 处的注释）；连续失败再把间隔拉长，最多 4 倍 cooldown。
        backoff = 1 + min(_consecutive_send_failures, 3)
        wait = cfg["cooldown"] * backoff - (time.time() - _last_reply_at)
        if wait > 0:
            time.sleep(wait)

        log(
            f"[{scene}] {name} ← {_redact_text(preview)!r} → {_redact_text(text, 200)!r}",
            scope="send", message_id=mid, trace_id=trace,
        )
        if dry:
            # DRY-RUN 也走一遍标记解析，上线前核对素材是否就位
            for raw in parts:
                try:
                    _, medias = core_send.split_media_marks(raw)
                except Exception:  # noqa: BLE001  stub/异常环境回退
                    medias = []
                for kind, mname in medias:
                    found = core_send.find_media(mname)
                    log(f"    [媒体] DRY-RUN 解析 {kind}:{mname} → "
                        f"{found.name if found else '未找到'}")
            log("    DRY-RUN，未发送")
            stats["sent"] += 1
            continue

        # 真正按键之前先把素材补到本地：send.paste_media 只认本地文件，
        # 缺文件它只会打一行"未找到"。这里失败也不阻断，文字照发。
        if dify_plan and not faq_media_plan:
            dify_media = [(step["type"], step["name"]) for step in dify_plan if step["type"] != "text"]
            ready_media = media_fetch.prefetch(dify_media, base_url=(cfg.get("bridge_server") or "").strip(),
                                               token=(cfg.get("bridge_token") or "").strip(), log=log)
            if any(not ready_media.get(name) for _, name in dify_media):
                detail = "Dify 发送计划的素材未就绪，待核对后恢复"
                rlog.mark_held(mid, cid, detail)
                _last_error = detail
                stats["blocked"] += 1
                continue
        elif not dify_plan:
            _prefetch_media(parts, cfg)

        if not desktop_send_ready("health")[0]:
            stats["blocked"] += 1 + len(remaining)
            break

        # 按键之前先确认剪贴板可写，避免 Ctrl+F 打开搜索框后才卡住
        if not compat.wait_clipboard_writable(timeout=15):
            _last_error = "剪贴板被占用超过 15 秒"
            stats["deferred"] += 1
            log("    跳过：剪贴板被占用（向日葵同步？）", level="warning",
                scope="send", message_id=mid, trace_id=trace)
            break

        if recovered_name and not opening_claimed and not _recovered_name_still_safe(store, account, cid, it, name):
            rlog.mark_held(mid, cid, "入站或出站记录发生变化，等待核对")
            stats["blocked"] += 1
            continue
        if not rlog.queue_permitted(cid, mid) or cid in remote_cfg.takeover_sessions() or cid in remote_cfg.abandoned_sessions():
            stats["blocked"] += 1
            continue
        if chat_source is not None and _reply_source_identity() != chat_source:
            stats["blocked"] += 1
            continue
        if not recovering:
            try:
                # A newer message may not have reached the polling queue yet.
                refresh_store(store)
                if _pick_newer_inbound(store.messages(cid, limit=8), float(it.get("msg_time") or 0),
                                       str(store.self_id() or ""), str(mid)):
                    stats["superseded"] += 1
                    continue
            except Exception:
                stats["blocked"] += 1
                continue
        if not desktop_send_ready("health")[0]:
            stats["blocked"] += 1 + len(remaining)
            break
        if guarded_opening_reply and dify_plan:
            rlog.mark_held(mid, cid, "回复计划需要单独核对收件人，已保留")
            stats["blocked"] += 1
            continue
        send_started = time.time()
        if not rlog.begin_reply_attempt(mid, cid, scene, text):
            stats["blocked"] += 1
            continue
        reviewed_send_options = {}
        if reviewed_title_recovery:
            def authorize_reviewed_send() -> bool:
                if verified_followup and (_history_day(it["msg_time"]) != 0
                        or rlog.delivery_paused(account, cid, mid)
                        or _search_needs_cursor(store, account, peer, search)):
                    return False
                return (match_target(it, cfg["target"]) and _reply_source_identity() == chat_source
                        and _recovered_name_still_safe(store, account, cid, it, name))

            reviewed_send_options = {"authorize": authorize_reviewed_send, "authorize_before_paste": authorize_reviewed_send}
            if verified_followup:
                reviewed_send_options["verified_followup"] = True
        confirmed_parts = 0
        confirmed_outbounds = set()
        text_recorded = False
        send_evidence = {}

        def dispatch_current() -> bool:
            if cid in remote_cfg.takeover_sessions() or cid in remote_cfg.abandoned_sessions():
                return False
            if account and _recipient_account(store) != account:
                return False
            if chat_source is not None and _reply_source_identity() != chat_source:
                return False
            if plan_identity and _reply_plan_identity(cfg, hint, account) != plan_identity:
                return False
            try:
                if (recovered_name and not confirmed_parts and not opening_claimed
                        and not _recovered_name_still_safe(store, account, cid, it, name)):
                    return False
                if not recovering:
                    refresh_store(store)
                    if confirmed_parts and (recovered_name or catchup or reopening or opening_recovery):
                        history = _delivery_history(store, account, cid, mid, it["msg_time"])
                        if reopening:
                            history = _exclude_confirmed_opening(history, account, cid)
                        if (history is None or len(confirmed_outbounds) != confirmed_parts
                                or {str(row[0]) for row in history[1:]} != confirmed_outbounds
                                or any(str(row[0]) not in confirmed_outbounds or row[2] != account
                                       for row in history[1:])):
                            return False
                    if not opening_claimed and not confirmed_parts:
                        if reopening:
                            if not _catchup_still_unanswered(store, account, it, after_opening=True):
                                return False
                        elif catchup and not _catchup_still_unanswered(store, account, it):
                            return False
                    if opening_recovery and not confirmed_parts:
                        later_outbound = _opening_history(store, account, cid, since=float(it["msg_time"]))
                        if later_outbound is None or any(
                            (stamp, int(out_id)) > (int(it["msg_time"]), int(mid))
                            for out_id, stamp, _, _ in later_outbound
                        ):
                            return False
                    return not (_pick_newer_inbound(store.messages(cid, limit=8),
                        float(it.get("msg_time") or 0), str(store.self_id() or ""), str(mid))
                        or rlog.newer_pending(cid, mid, float(it.get("msg_time") or 0)))
                return True
            except Exception:
                return False

        try:
            # 打开回读：verify_db=False 时只要按了回车就记 sent，发没发出去不知道
            # （2026-11-07 实测：reply_log 记 sent，企微库里根本没有这条消息）。
            # expect_id 锁死落点，防止回车落到别的会话上。
            # 多段回复（parts）逐条发送，段间隔 2 秒防折叠/限流；任何一段失败即止。
            # 每段先剥离【图片:x】/【视频:x】标记：剩余文本照常走键鼠发送，
            # 文本发出后媒体逐个粘贴；媒体任何异常不影响文本已发状态。
            # 冷却在按键前更新：无论成败，这次键鼠操作都算数——失败不再
            # "零成本"立即打下一个会话（2026-11-16 掉登录事故的操作模式）。
            _last_reply_at = time.time()
            attempt_started = time.monotonic()
            status, detail = "failed", "未发送"
            text_receipt = ""
            if faq_media_plan:
                status, detail, confirmed_parts = _send_faq_plan(
                    store, cfg, confirmed_term or name, cid, dify_plan, lambda msg: log(f"    {msg}", scope="send", message_id=mid, trace_id=trace),
                    authorize_asset=lambda filename: _brain.authorize_faq_media(agent_trace_id, cid, filename),
                    source=chat_source,
                    evidence=send_evidence, dispatch_guard=dispatch_current,
                    recovery_dispatch=bool(recovered_name or catchup or reopening),
                )
            elif dify_plan:
                def confirm_dify_part(receipt):
                    nonlocal confirmed_parts
                    confirmed_parts += 1
                    if receipt:
                        confirmed_outbounds.add(str(receipt).rpartition(":")[2])

                status, detail, confirmed_parts = _send_dify_plan(
                    store, name, cid, dify_plan, lambda msg: log(f"    {msg}", scope="send", message_id=mid, trace_id=trace),
                    evidence=send_evidence, dispatch_guard=dispatch_current,
                    recovery_dispatch=bool(recovered_name or catchup or reopening),
                    on_confirmed=confirm_dify_part,
                )
            for idx, raw_part in enumerate([] if dify_plan else parts):
                try:
                    body, medias = core_send.split_media_marks(raw_part)
                except Exception:  # noqa: BLE001
                    body, medias = raw_part, []
                if body:
                    status, detail, text_receipt = _send_text(
                        store, confirmed_term or name, cid, body, route="auto",
                        require_recipient=bool(confirmed_term), recovery_term=confirmed_term,
                        log_fn=lambda s: log(f"    {s}", scope="send", message_id=mid, trace_id=trace),
                        message_id=mid, trace_id=trace, part=idx + 1, parts=len(parts), **reviewed_send_options,
                        evidence=send_evidence, dispatch_guard=dispatch_current,
                        recovery_dispatch=bool(recovered_name or catchup or reopening),
                    )
                    if status != "sent":
                        break
                    confirmed_parts += 1
                    if text_receipt:
                        confirmed_outbounds.add(str(text_receipt).rpartition(":")[2])
                elif not confirmed_parts:
                    status, detail = "unknown", "纯媒体段缺少本轮已核验的目标会话，请人工核对"
                    break
                # Both inline and structured attachments belong to the current turn.
                # A text receipt alone cannot confirm an attachment.
                if idx == len(parts) - 1:
                    medias = [*medias, *agent_medias]
                for kind, mname in medias:
                    asset_kind = {"图片": "image", "视频": "video"}.get(kind, kind)
                    if asset_kind not in ("image", "video") or not mname.strip():
                        status, detail = "blocked", "媒体名称或类型无效"
                        break
                    try:
                        ready, detail = media_fetch.ensure_media(
                            mname, "视频" if asset_kind == "video" else "图片",
                            base_url=(cfg.get("bridge_server") or cfg.get("server") or "").strip(),
                            token=(cfg.get("bridge_token") or cfg.get("device_token") or "").strip(),
                            log=lambda msg: log(msg, scope="media", message_id=mid, trace_id=trace),
                        )
                        if not ready:
                            status = "blocked"
                            break
                        _last_reply_at = time.time()
                        status, detail, receipt = _send_agent_media_readback(
                            store, cid, mname, asset_kind,
                            lambda msg: log(msg, scope="media", message_id=mid, trace_id=trace),
                            route="auto", authorize=dispatch_current,
                        )
                        if status == "sent" and not receipt:
                            status, detail = "unknown", "媒体缺少原会话出站回执"
                        if status != "sent":
                            break
                        confirmed_parts += 1
                        confirmed_outbounds.add(receipt.rpartition(":")[2])
                        log("media_confirmed", scope="media", kind=asset_kind, message_id=mid,
                            trace_id=trace, outbound_id=receipt.rpartition(":")[2])
                    except Exception as exc:
                        status, detail = "unknown", f"媒体发送未确认（{type(exc).__name__}）"
                        break
                if status != "sent":
                    break
                if idx < len(parts) - 1:
                    time.sleep(2.0)
            duration_ms = int((time.time() - send_started) * 1000)
            if status == "unknown" or (status in ("failed", "blocked") and confirmed_parts):
                # 回车已按但回读解密库确认不了落点：结果不明。不能记 sent
                #（可能静默丢失），也不能记 failed（下轮自动补发可能重复发送）。
                # 记 unknown 不参与自动补发，核对后只能逐条恢复。
                if confirmed_parts:
                    detail = f"已确认 {confirmed_parts} 条消息，其余未完成：{detail}"
                rlog.mark_unknown(mid, cid, detail, scene, text, partial=bool(confirmed_parts))
                if _brain is not None:
                    _brain.log_delivery(agent_trace_id, "unknown", session_key=cid, detail=detail)
                _last_error = detail[:200]

                if status != "blocked" and not _is_target_miss(detail):
                    _consecutive_send_failures += 1
                stats["unknown"] += 1
                log("wecom_send_hold", level="warning", scope="send", route="auto",
                    message_id=mid, trace_id=trace, duration_ms=duration_ms, confirmed_parts=confirmed_parts)
                break
            elif status == "sent":
                rlog.mark_sent(mid, cid, scene, text, duration_ms=duration_ms, verified=True)
                if _brain is not None:
                    _brain.log_delivery(agent_trace_id, "sent", session_key=cid, detail=detail,
                                        message_id=text_receipt if len(parts) == 1 else "")
                text_recorded = True

                _consecutive_send_failures = 0
                _last_error = ""
                # 发出去了就清掉卡死计时，下一轮从零开始。
                _send_stall.pop(stall_key, None)
                stats["sent"] += 1
                log(f"    已发送：{detail}", scope="send",
                    message_id=mid, trace_id=trace, duration_ms=duration_ms)


                # 位置卡：客户问定位时服务端给出面试点坐标，文本送达后再补发原生卡。
                # 文本已确认才发；失败只记日志，不重试（防重复、防风控）。
                if agent_card:
                    _last_reply_at = time.time()
                    try:
                        ok_card, detail_card = _send_location_to_recipient(
                            store, cid, agent_card.get("lng"), agent_card.get("lat"),
                            str(agent_card.get("address") or ""), str(agent_card.get("name") or ""),
                            log=lambda s: log(f"    {s}"),
                        )
                    except Exception as exc:  # noqa: BLE001
                        ok_card, detail_card = False, f"{type(exc).__name__}: {exc}"
                    log(f"    [位置卡] {agent_card.get('name') or ''} "
                        f"{'已发送' if ok_card else '发送失败：' + detail_card}",
                        level="info" if ok_card else "warning",
                        scope="media", message_id=mid, trace_id=trace)
            else:
                if verified_followup:
                    # Keep the reservation on every veto, including a dispatch
                    # race. A deferred or failed recovery must not re-arm it.
                    rlog.mark_held(mid, cid, detail, scene)
                elif status == "blocked" and send_evidence.get("deferred") and not confirmed_parts:
                    rlog.defer_reply_attempt(mid, cid, "catchup-after-opening" if reopening else recovery_step)
                    stats["deferred"] += 1
                    continue
                elif (status == "blocked" and detail == _RECIPIENT_ALIAS_MISSING
                        and send_evidence.get("unsent") and not confirmed_parts):
                    if not rlog.mark_recipient_blocked(mid, cid, detail, reserved_unsent=True):
                        rlog.mark_held(mid, cid, detail, scene)
                elif status == "blocked" and detail == _RECIPIENT_BLOCKED:
                    hold_reason = _recipient_hold_reason(send_evidence, detail)
                    recoverable = hold_reason != detail or send_evidence.get("picker_hold") or send_evidence.get("misroute_hold")
                    if not (recoverable and not confirmed_parts
                            and rlog.mark_recipient_blocked(mid, cid, hold_reason, reserved_unsent=True)):
                        rlog.mark_held(mid, cid, detail, scene)
                        if (managed and not recovering and not catchup and not reopening and not opening_claimed
                                and scene == "Agent" and plan_identity and chat_source and chat_source[0] == "agent"
                                and send_evidence.get("heading_before_paste") and send_evidence.get("unsent")
                                and len(parts) == 1 and not (agent_card or agent_medias or dify_plan or medias)):
                            outcome = rlog.queue_reply_recovery(
                                cid, str(mid), reason="窗口核验在粘贴前拦截单条文字", operator="自动补回",
                                title_recovery=True)
                            log("followup_recovery", scope="queue", message_id=mid, outcome=outcome)
                else:
                    rlog.mark_failed(mid, cid, detail, scene, text)
                    if track_stall and status == "failed":
                        _record_failed_send(stall_key, attempt_started)
                    if send_evidence.get("unsent") and not confirmed_parts:
                        rlog.retry_unsent_plan(cid, mid)
                if _brain is not None:
                    _brain.log_delivery(agent_trace_id, "failed", session_key=cid, detail=detail)
                _last_error = detail[:200]

                if status == "blocked":
                    stats["blocked"] += 1
                elif _is_target_miss(detail):
                    # 落点不确定不锁全局，只记该条失败
                    stats["failed"] += 1
                else:
                    _consecutive_send_failures += 1
                    stats["failed"] += 1
                log(f"    发送失败：{detail}", level="warning", scope="send",
                    message_id=mid, trace_id=trace, duration_ms=duration_ms)
        except Exception as exc:  # noqa: BLE001
            _last_error = f"发送流程异常（{type(exc).__name__}），请核对实际落点"
            if not text_recorded:
                rlog.mark_unknown(mid, cid, _last_error, scene, text, partial=bool(confirmed_parts))
                if _brain is not None:
                    _brain.log_delivery(agent_trace_id, "unknown", session_key=cid, detail=_last_error)
                stats["unknown"] += 1

            _consecutive_send_failures += 1
            log("    发送流程异常", level="error", scope="send", exception_type=type(exc).__name__,
                message_id=mid, trace_id=trace)
            break

    if items:
        log(f"[队列] 本轮结束：{stats} 耗时 {int((time.time() - started_at) * 1000)}ms",
            scope="queue")
    return stats


def _session_index(store: Store) -> dict[str, str]:
    """会话名 → 真实会话 id（群是 R: 前缀，单聊是 S: 前缀）。读不到返回空字典。

    一次查询同时供两件事用：盲发前校验名字存在、群名换成真实 id 做落点回读。
    """
    try:
        sessions = store.sessions(limit=500)
    except Exception:  # noqa: BLE001
        return {}
    index: dict[str, str] = {}
    for item in sessions:
        name = (item.get("name") or "").strip()
        if name and name not in index:
            index[name] = str(item.get("id") or "")
    return index


def _session_names(store: Store) -> set[str]:
    """企微本地会话表里的全部会话名，用于人工发送前校验目标真实存在。"""
    return set(_session_index(store))


def _normalize_outbound_text(text: str) -> str:
    return text.replace("\r\n", "\n").replace("\r", "\n").strip()


def _fragmented_outbound_text(data: object, *, single: bool = False) -> str | None:
    """Decode only the observed text-only WeCom envelope, including every fragment."""
    if not isinstance(data, (bytes, bytearray)):
        return None

    def field(buf, offset, tag):
        if offset >= len(buf) or buf[offset] != tag:
            raise ValueError("unexpected field")
        offset += 1
        length = 0
        for shift in range(0, 35, 7):
            byte = buf[offset]
            offset += 1
            length |= (byte & 0x7f) << shift
            if byte < 0x80:
                end = offset + length
                if end > len(buf):
                    raise ValueError("truncated field")
                return buf[offset:end], end
        raise ValueError("invalid field length")

    fragments = []
    offset = 0
    try:
        while offset < len(data):
            segment, offset = field(data, offset, 0x0a)
            if not segment.startswith(b"\x08\x00"):
                return None
            inner, consumed = field(segment, 2, 0x12)
            text, end = field(inner, 0, 0x0a)
            if consumed != len(segment) or end != len(inner):
                return None
            fragments.append(text.decode("utf-8"))
    except (IndexError, ValueError):
        return None
    return "".join(fragments) if fragments and (single or len(fragments) > 1) else None


def _opening_outbound_text(content: object) -> str:
    if isinstance(content, str):
        return _normalize_outbound_text(content)
    return _normalize_outbound_text(_fragmented_outbound_text(content, single=True) or "")


def _decoded_outbound_text(content) -> str:
    return _normalize_outbound_text(_fragmented_outbound_text(content) or _pb_text(content) or "")


def _local_message_watermark(store: Store) -> int | None:
    try:
        connection = store._conn("message.db")
        if connection is not None:
            with closing(connection):
                value = connection.execute("SELECT COALESCE(MAX(message_id), 0) FROM message_table").fetchone()[0]
                return value if type(value) is int and value >= 0 else None
    except (OSError, sqlite3.Error):
        pass
    return None


def _unique_misroute_outbound(store: Store, account: str, watermark: int, sent_after: float, body: str) -> str:
    try:
        if _recipient_account(store) != account:
            return ""
        lower, upper = math.floor(sent_after), time.time()
        connection = store._conn("message.db")
        if connection is None:
            return ""
        with closing(connection):
            rows = connection.execute("""SELECT conversation_id,send_time,content FROM message_table
                WHERE message_id>? AND sender_id=? AND content_type IN (0,2,573)
                ORDER BY message_id LIMIT 101""", (watermark, account)).fetchall()
        if len(rows) > 100:
            return ""
        expected = _normalize_outbound_text(body)
        if not expected:
            return ""
        matches = []
        for cid, stamp, raw in rows:
            if not isinstance(stamp, (int, float)) or not math.isfinite(stamp):
                continue
            while stamp > 32_503_680_000:
                stamp /= 1000
            if lower <= stamp <= upper and expected == (_opening_outbound_text(raw) or _decoded_outbound_text(raw)):
                matches.append((cid, stamp))
        # A seconds-only row from the dispatch second could have been in the
        # source WAL before Enter and reached the read-only cache after it.
        return str(matches[0][0] or "") if len(matches) == 1 and matches[0][1] > sent_after else ""
    except (OSError, sqlite3.Error, ValueError, TypeError):
        return ""


def _outbound_snapshot(store: Store, contact_id: str, *,
                       fragmented_only: bool = False, include_type_zero: bool = False,
                       sent_after: float = 0, sent_before: float | None = None) -> dict[str, str] | None:
    """Read the decrypted database, preserving the difference between empty and unreadable."""
    try:
        me = store.self_id()
        if not isinstance(me, str) or me in ("", "unknown"):
            return None
        connection = store._conn("message.db")
        if connection is None:
            return None
        text_types = "0, 2, 573" if include_type_zero else "2, 573"
        with closing(connection):
            if sent_before is not None:
                rows = connection.execute(
                    f"""SELECT message_id,content,conversation_id FROM message_table
                       WHERE sender_id=? AND content_type IN ({text_types}) AND send_time BETWEEN ? AND ?
                       ORDER BY send_time DESC,message_id DESC LIMIT 101""",
                    (me, math.floor(sent_after), math.floor(sent_before)),
                ).fetchall()
                if len(rows) > 100:
                    return None
                return {str(mid) if cid == contact_id else f"{cid}:{mid}": _opening_outbound_text(content)
                        for mid, content, cid in rows if mid}
            rows = connection.execute(
                f"""SELECT message_id,content FROM message_table
                   WHERE conversation_id=? AND sender_id=? AND content_type IN ({text_types})
                   ORDER BY send_time DESC,message_id DESC LIMIT 100""", (contact_id, me),
            ).fetchall()
        if fragmented_only:
            return {str(mid): _normalize_outbound_text(_fragmented_outbound_text(content) or "")
                    for mid, content in rows if mid}
        return {str(mid): _decoded_outbound_text(content) for mid, content in rows if mid}
    except Exception:  # noqa: BLE001
        return None


def flush_manual_receipts(bridge, *, force: bool = False) -> bool:
    """Only retry HTTP receipts, including while WeCom is offline."""
    global _last_receipt_retry_at, _last_error
    pending = None
    def blocks(rows):
        return rows is None or any(item.get("purpose") not in {"appointment_remark", "appointment_notice", "appointment_location", "recontact"} for item in rows)
    try:
        server, device = bridge.base_url, bridge.device_code
        pending = rlog.pending_manual_receipts(server, device)
        if not pending:
            return True
        # A follow-up receipt is durable already. Let the normal sender drain first.
        # Explicit --flush-receipts still attempts it while the reception loop is stopped.
        if not force and _recontact_main_busy():
            pending = [item for item in pending if item.get("purpose") != "recontact"]
            if not pending:
                return True
        if not force and time.time() - _last_receipt_retry_at < RECEIPT_RETRY_INTERVAL:
            return not blocks(pending)
        _last_receipt_retry_at = time.time()
        pending.sort(key=lambda item: item.get("purpose") == "recontact")
        for item in pending:
            deferred = (item.get("purpose") == "appointment_remark" and item["status"] == "failed"
                        and item.get("error") == "recipient_picker_open")
            try:
                status = "deferred" if deferred else item["status"]
                args = (item["command_id"], item["lease_token"], status, item["message_id"])
                error = item.get("error", "")
                response = bridge.receipt(*args, error) if error else bridge.receipt(*args)
                if response.get("ok") is not True:
                    raise ValueError("Receipt response did not acknowledge success")
                rlog.mark_manual_receipt(server, device, item["command_id"], item["lease_token"], "acked")
                log(f"[回执] #{item['command_id'][:8]} {status} 已确认",
                    scope="manual", command_id=item["command_id"])
            except HTTPError as exc:
                if exc.code in (409, 422) or (deferred and exc.code == 403):
                    rlog.mark_manual_receipt(server, device, item["command_id"], item["lease_token"], "rejected", f"HTTP {exc.code}; manual review required")
                    _last_error = f"回执冲突待核对：#{item['command_id'][:8]} HTTP {exc.code}"
                    log(f"[回执] {_last_error}", level="warning",
                        scope="manual", command_id=item["command_id"])
                    continue
                if item.get("purpose") not in {"appointment_remark", "appointment_notice", "appointment_location", "recontact"}:
                    raise
                log("[回执] 暂未确认，仅暂停对应自动任务", level="warning", scope="manual", command_id=item["command_id"])
                if item.get("purpose") == "recontact":
                    break
            except Exception:
                if item.get("purpose") not in {"appointment_remark", "appointment_notice", "appointment_location", "recontact"}:
                    raise
                log("[回执] 暂未确认，仅暂停对应自动任务", level="warning", scope="manual", command_id=item["command_id"])
                if item.get("purpose") == "recontact":
                    break
        return not blocks(rlog.pending_manual_receipts(server, device))
    except Exception as exc:  # noqa: BLE001
        _last_error = f"回执未确认：{agent_client.describe_error(exc)}"[:200]
        log(f"[回执] {_last_error}；保留记录，稍后只补传回执", level="warning", scope="manual")
        return not blocks(pending)


def _recontact_main_busy() -> bool:
    try:
        head = rlog.pending(limit=1)
        return bool((head and (head[0].get("priority") or not rlog.is_contact_welcome(head[0])))
                    or rlog.opening_card_pending_count())
    except Exception:  # A damaged local queue must never authorize an automatic follow-up.
        return True


def _recontact_scan_inbound(store: Store, cfg: dict) -> bool:
    """Read-only WeCom refresh plus the existing inbound ledger scan; no UI."""
    try:
        directory = getattr(store, "data_dir", None)
        if not isinstance(directory, Path) or not (directory / "message.db").is_file():
            return False
        active = find_data_dir()
        if not active or directory.resolve() != active.resolve() or not _recipient_account(store):
            return False
        refresh_store(store)
        scan(store, cfg)
        return True
    except Exception:
        return False  # Optional follow-up must yield when new inbound cannot be read.


def _recontact_latest_inbound(store: Store, account: str, cid: str) -> tuple[float, str] | None:
    peer = _recipient_other(account, cid)
    data_dir = getattr(store, "data_dir", None)
    if not peer or not isinstance(data_dir, Path) or not (data_dir / "message.db").is_file():
        return None
    try:
        refresh_store(store)
        database = store._conn("message.db")
        if database is None:
            return None
        with closing(database):
            row = database.execute(
                """SELECT CASE WHEN send_time>32503680000 THEN send_time/1000.0 ELSE send_time END AS stamp,
                          message_id FROM message_table WHERE conversation_id=? AND CAST(sender_id AS TEXT)=?
                   ORDER BY stamp DESC, message_id DESC LIMIT 1""",
                (cid, peer),
            ).fetchone()
        return (_to_ts(row[0]) * 1000, str(row[1])) if row else None
    except (OSError, RuntimeError, TypeError, ValueError, sqlite3.Error):
        return None


def _opening_turn_current(store, account, cid, inbound_id, delivered_at):
    """A later outbound, including a manual reply in the same second, ends this opening."""
    peer = _recipient_other(account, cid)
    if not peer or rlog._queue_account != account or type(delivered_at) is not int or delivered_at <= 0:
        return False
    try:
        with closing(store._conn("message.db")) as db:
            rows = db.execute("""SELECT message_id,send_time,CAST(sender_id AS TEXT),content_type
                FROM message_table WHERE conversation_id=? AND content_type IS NOT 1011
                ORDER BY CASE WHEN send_time>32503680000 THEN send_time/1000.0 ELSE send_time END DESC,
                         message_id DESC LIMIT 3""", (cid,)).fetchall()
        if len(rows) != 3:
            return False
        card, text, inbound = rows
        if (str(inbound[0]) != str(inbound_id) or inbound[2] != peer
                or text[2] != account or text[3] not in (0, 2, 573)
                or card[2] != account or card[3] not in (6, 48)
                or _to_ts(card[1]) * 1000 != delivered_at):
            return False
        with rlog._welcome_conn() as ledger:
            return bool(ledger.execute("""SELECT 1 FROM opening_cards WHERE conv_id=? AND trigger_id=?
                AND text_id=? AND message_id=? AND state='sent'""",
                (cid, str(inbound_id), f"{cid}:{text[0]}", f"{cid}:{card[0]}")).fetchone())
    except (AttributeError, OSError, RuntimeError, TypeError, ValueError, sqlite3.Error):
        return False


def _execute_recontact(store: Store, cfg: dict, bridge, command: dict, log_fn) -> tuple[str, str, str]:
    """Authorize one server-selected part, then use the existing guarded sender."""
    global _last_reply_at, _recipient_proof
    cid = str(command.get("contact_id") or "")
    account = str(command.get("recontact_account_id") or "")
    inbound_before = command.get("recontact_inbound_before_ms")
    inbound_source = str(command.get("recontact_inbound_source") or "")
    opening_followup = "recontact_opening_at" in command
    kind = command.get("recontact_kind")
    content = command.get("content")
    name = str(command.get("nickname") or "").strip()
    deadline = command["lease_until"]
    if not account or _recipient_account(store) != account:
        return "failed", "本机企微登录账号与复聊指令不匹配", ""
    peer = _recipient_other(account, cid)
    # Blank display names require the bridge event for the exact latest inbound.
    # authorize() checks that event and _send_text must prove the original chat.
    if (not isinstance(content, str) or not content.strip() or not peer
            or (not name and not inbound_source.startswith("bridge-inbound:"))
            or is_system_conv(cid, name) or type(inbound_before) is not int or inbound_before < 0
            or kind not in ("text", "location", "image", "video")):
        return "failed", "复聊指令缺少有效的内容或会话资料", ""

    path = f"/api/v1/bridge/devices/{quote(bridge.device_code, safe='')}/recontact-check"
    payload = {"command_id": command["id"], "lease_token": command["lease_token"]}
    denial = ""
    last_stamp = last_inbound = None
    scan_stamp = None

    def normal_reply_reason() -> str:
        nonlocal scan_stamp
        directory = getattr(store, "data_dir", None)
        signature = wal_signature(directory) if isinstance(directory, Path) else None
        if signature is None or signature != scan_stamp:
            if not _recontact_scan_inbound(store, cfg):
                return "recontact-deferred:source_unavailable"
            # Keep the pre-scan stamp: a write during refresh must be read again.
            scan_stamp = signature
        return "recontact-deferred:normal_reply" if _recontact_main_busy() else ""

    def active_account_matches() -> bool:
        try:
            current = find_data_dir()
            return bool(current and isinstance(store.data_dir, Path) and store.data_dir.resolve() == current.resolve()
                        and _recipient_account(store) == account)
        except (OSError, RuntimeError, KeyError):
            return False

    def authorize() -> bool:
        nonlocal denial, last_stamp, last_inbound
        if deadline <= time.time() * 1000:
            denial = "复聊指令已过期"
        elif reason := normal_reply_reason():
            denial = reason
        elif (state := rlog.queue_contact_state(cid)) in ("sending", "waiting", "paused", "held", "unknown"):
            denial = ("recontact-deferred:normal_reply" if state in ("sending", "waiting")
                      else "该客户本轮已暂停或待核对")
        elif not active_account_matches():
            denial = "本机企微登录账号已切换或无法核对"
        elif cid in remote_cfg.takeover_sessions() or cid in remote_cfg.abandoned_sessions():
            denial = "会话已接管或结束"
        else:
            try:
                response = bridge._request("POST", path, payload)
            except Exception:  # A missing or interrupted authorization is a veto.
                response = None
            if not isinstance(response, dict) or response.get("ok") is not True:
                denial = str(response.get("reason") or "复聊发送授权未确认") if isinstance(response, dict) else "复聊发送授权未确认"
                if denial == "优先处理正常回复":
                    denial = "recontact-deferred:normal_reply"
                return False
            data_dir = getattr(store, "data_dir", None)
            stamp = wal_signature(data_dir) if isinstance(data_dir, Path) else None
            if stamp is None or stamp != last_stamp or last_inbound is None:
                last_inbound = _recontact_latest_inbound(store, account, cid)
                last_stamp = stamp
            if last_inbound is None:
                denial = "无法读取企微会话最新回复"
            elif last_inbound[0] > inbound_before:
                denial = "候选人已回复，复聊停止"
            elif inbound_source and "bridge-inbound:" + sha256(
                json.dumps([bridge.device_code, f"{cid}:{last_inbound[1]}"], ensure_ascii=False, separators=(",", ":")).encode()
            ).hexdigest() != inbound_source:
                denial = "候选人最近一条来信已变化，复聊停止"
            elif opening_followup and (not inbound_source or not _opening_turn_current(
                    store, account, cid, last_inbound[1], command["recontact_opening_at"])):
                denial = "开场后会话已变化或原定位卡无法核对，停止复聊"
            elif deadline <= time.time() * 1000:
                denial = "复聊指令已过期"
            elif not active_account_matches():
                denial = "本机企微登录账号已切换或无法核对"
            elif reason := normal_reply_reason():
                denial = reason
            else:
                denial = ""
        return not denial

    wait = cfg["cooldown"] - (time.time() - _last_reply_at)
    if wait > 0:
        time.sleep(wait)
    if not authorize():
        return "failed", denial, ""
    if not compat.wait_clipboard_writable(timeout=15):
        return "failed", "剪贴板持续被占用", ""

    if kind in ("text", "location"):
        if not authorize():
            return "failed", denial, ""
        previous_reply_at = _last_reply_at
        _last_reply_at = time.time()
        evidence = {}
        # authorize() just matched the device-scoped inbound event to this local message.
        verified_mid = last_inbound[1] if inbound_source and last_inbound else None
        status, detail, message_id = _send_text(
            store, name, cid, content, route="recontact", log_fn=log_fn,
            message_id=verified_mid, recovery_dispatch=bool(verified_mid),
            prefer_opening=opening_followup and command.get("recontact_attempt") == 2,
            require_recipient=True, authorize=authorize, authorize_before_paste=authorize,
            dispatch_guard=authorize, evidence=evidence, command_id=command["id"],
        )
        if (status == "blocked" and not denial and not message_id and evidence.get("unsent")
                and detail in (_RECIPIENT_BLOCKED, _RECIPIENT_ALIAS_MISSING)):
            _last_reply_at = previous_reply_at
            return "failed", "recontact-deferred:recipient_unverified", ""
        if status not in ("sent", "unknown") and denial.startswith("recontact-deferred:"):
            # Never turn a possibly dispatched attempt into an automatic retry.
            if evidence.get("unsent"):
                _last_reply_at = previous_reply_at  # No send: do not delay the normal reply's cooldown.
                return "failed", denial, ""
            return "unknown", detail, ""
    else:
        alias = re.fullmatch(r"dify-asset-[1-9]\d*-([a-f0-9]{64})\.(jpe?g|png|mp4)", content)
        if not alias or (kind == "video") != (alias[2] == "mp4"):
            return "failed", "复聊素材引用无效", ""
        ready, detail = media_fetch.ensure_media(
            content, "图片" if kind == "image" else "视频", base_url=bridge.base_url, token=bridge.token, log=log_fn,
        )
        if not ready:
            return "failed", f"复聊素材未就绪：{detail}", ""
        file = media_fetch.local_file(content)
        if file is None or sha256(file.read_bytes()).hexdigest() != alias[1]:
            return "failed", "复聊素材校验失败", ""
        if _recipient_binding_enabled and not remote_cfg.recipient_binding_account_active(account):
            return "failed", _RECIPIENT_BLOCKED, ""
        binding = deepcopy(remote_cfg.recipient_bindings(account).get(cid)) if _recipient_binding_enabled else None
        term, _ = _resolve_recipient(store, cid, binding)
        # 同 _send_text：加密 peer id 走 session.db 显示名兜底，否则复聊素材
        # 对这类客户永远停在「无法核对当前窗口的收件人」。
        term = term or _conversation_peer_name(store, cid)
        if not term or (binding and binding.get("status") != "verified"):
            return "failed", "复聊素材发送前无法核对当前窗口的收件人", ""
        heading = _recipient_heading()
        # 特殊昵称必须沿用同一会话的已核验证据，否则走 open_only 重新取证。
        # 2026-12-08：截不到标题（heading 为 None）不再触发重新取证——重新取证
        # 同样依赖标题，必然再失败一次，结果是复聊素材一条也发不出去。
        special_name = _needs_exact_recipient_heading(store, peer, name)
        if heading and _recipient_proof != (cid, heading) and (
            special_name or (
                _recipient_ocr_enabled
                and _recipient_key(_recognize_recipient_heading(heading, term)) != _recipient_key(term)
            )
        ):
            if not authorize():
                return "failed", denial, ""
            _last_reply_at = time.time()
            opened, _, _ = _send_text(
                store, name, cid, "", route="recontact", log_fn=log_fn,
                authorize=authorize, open_only=True, command_id=command["id"],
            )
            proof = _recipient_proof
            if opened != "ready" or not proof or proof[0] != cid:
                return "failed", denial or "复聊素材发送前无法核对收件人会话", ""
            heading = proof[1]
        else:
            _recipient_proof = (cid, heading) if heading else None

        def authorize_media() -> bool:
            return bool(authorize() and (heading is None or _recipient_heading() == heading) and (
                not _recipient_binding_enabled or (
                    remote_cfg.recipient_binding_account_active(account)
                    and remote_cfg.recipient_bindings(account).get(cid) == binding
                )
            ))

        _last_reply_at = time.time()
        status, detail, message_id = _send_agent_media_readback(
            store, cid, content, kind, log_fn, route="recontact", authorize=authorize_media,
        )
    if status == "sent" and message_id.startswith(cid + ":") and message_id[len(cid) + 1:]:
        return "succeeded", "", message_id
    if status in ("sent", "unknown"):
        return "unknown", detail, ""
    # Media failures do not prove that its paste/send action was never dispatched.
    if denial.startswith("recontact-deferred:"):
        return "unknown", "复聊已让路，媒体发送结果需核对", ""
    return "failed", denial or detail, ""


def _execute_manual_attachment(store: Store, cfg: dict, bridge, command: dict, log_fn, *,
                               authorize=None, authorize_enter=None) -> tuple[str, str, str]:
    global _last_reply_at
    attachment = command.get("attachment")
    if not isinstance(attachment, dict):
        return "failed", "缺少素材内容", ""
    card = _location_value(attachment.get("location")) if attachment.get("kind") == "location" else None
    text = command.get("content", "") if attachment.get("kind") == "text" else ""
    media = attachment.get("media") if attachment.get("kind") == "image" else None
    digest = re.fullmatch(r"dify-asset-[1-9]\d*-([a-f0-9]{64})\.(?:jpe?g|png)", media) if isinstance(media, str) else None
    if card is None and digest is None and not (isinstance(text, str) and text.strip()):
        return "failed", "位置卡内容或图片引用无效", ""
    account = str(attachment.get("account_id") or "")
    cid = str(command.get("contact_id") or "")
    name = str(command.get("nickname") or "").strip()

    def permitted() -> bool:
        return (command["lease_until"] > time.time() * 1000 and _opening_account_matches(store, account)
                and desktop_send_ready("health")[0] and (authorize is None or authorize()))

    if not _recipient_search_signature(name) and _recipient_account(store) == account:
        name = _recipient_term_for_send(store, cid, allow_session=False)
    if not name or is_system_conv(cid, name) or not _recipient_other(account, cid) or not permitted():
        return "failed", "企微账号、收件人或发送时效无法确认", ""
    if digest:
        ready, detail = media_fetch.ensure_media(media, "图片", base_url=bridge.base_url, token=bridge.token, log=log_fn)
        if not ready:
            return "failed", f"服务器图片未就绪：{detail}", ""
        file = media_fetch.local_file(media)
        if file is None or sha256(file.read_bytes()).hexdigest() != digest[1]:
            return "failed", "服务器图片校验失败", ""
    wait = cfg["cooldown"] - (time.time() - _last_reply_at)
    if wait > 0:
        time.sleep(wait)
    if not permitted() or not compat.wait_clipboard_writable(timeout=15) or not permitted():
        return "failed", "企微窗口或剪贴板未就绪，素材未发送", ""
    recovery_anchor = attachment.get("recovery_anchor")
    if recovery_anchor is not None and (not isinstance(recovery_anchor, dict)
            or recovery_anchor.get("direction") != ("inbound" if text else "outbound")):
        return "failed", _RECIPIENT_BLOCKED, ""
    _last_reply_at = time.time()
    if text:
        status, detail, mid = _send_text(store, name, cid, text, route="manual_attachment", log_fn=log_fn,
                                         require_recipient=True, authorize=permitted, authorize_before_paste=permitted,
                                         dispatch_guard=permitted, command_id=command["id"], recovery_anchor=recovery_anchor)
        if status == "sent" and mid.startswith(cid + ":") and mid[len(cid) + 1:]:
            return "succeeded", "", mid
        return ("failed" if status in ("failed", "blocked") else "unknown"), detail, ""
    opened, detail, _ = _send_text(store, name, cid, "", route="appointment_notice" if authorize else "manual_attachment", log_fn=log_fn,
                                   authorize=permitted, open_only=True, prepare_draft=True,
                                   require_recipient=authorize is not None,
                                   retry_missing_heading=card is not None, command_id=command["id"], recovery_anchor=recovery_anchor)
    proof = _recipient_proof
    if opened != "ready" or not proof or proof[0] != cid:
        return "failed", detail or "素材发送前无法核对收件人", ""

    def same_session() -> bool:
        return (permitted() and _recipient_proof == proof and _recipient_unchanged(store, cid)
                and (recovery_anchor is None or bool(_attachment_recovery_anchor(store, account, cid, recovery_anchor))))

    if not same_session():
        return "failed", "发送前会话已变化，素材未发送", ""
    if card:
        before = _location_outbound(store, cid, "")
        if before is None:
            return "failed", "位置卡发送前无法读取目标会话记录", ""
        def can_enter() -> bool:
            return (authorize_enter is None or authorize_enter()) and same_session()

        status, detail, mid = _send_opening_card(store, cid, card, before, "", same_session, can_enter)
    else:
        status, detail, mid = _send_agent_media_readback(store, cid, media, "manual_image", log_fn, route="manual", authorize=same_session)
    if status == "sent" and mid.startswith(cid + ":") and mid[len(cid) + 1:]:
        return "succeeded", "", mid
    return ("failed" if status in ("failed", "blocked", "deferred") else "unknown"), detail, ""


def _execute_appointment_notice(store: Store, cfg: dict, bridge, command: dict, log_fn) -> tuple[str, str, str]:
    """Run one part of the appointment using a lease and the verified private remark."""
    global _last_reply_at
    account = str(command.get("appointment_account_id") or "")
    cid = str(command.get("contact_id") or "")
    remark = str(command.get("appointment_remark") or "")
    peer = _recipient_other(account, cid)
    if not peer or cid != command.get("appointment_conversation_id") or not remark:
        return "failed", "预约通知的私聊收件人无法核对", ""
    code = quote(bridge.device_code, safe="")
    checked_at = float("-inf")

    def allowed(*, renew: bool = False) -> bool:
        nonlocal checked_at
        if (command["lease_until"] <= time.time() * 1000 or str(store.self_id() or "") != account
                or not desktop_send_ready("health")[0]):
            return False
        try:
            refresh_store(store)
            names = _recipient_names(store)
            actual = next((value for value in names[1].get(peer, ()) if value), "") if names else ""
            if (str(store.self_id() or "") != account or actual != remark
                    or names[2].get(_recipient_key(remark)) != {peer}):
                return False
            if renew or monotonic() - checked_at >= 3:
                response = bridge._request("POST", f"/api/v1/bridge/devices/{code}/appointment-check",
                                           {"command_id": command["id"], "lease_token": command["lease_token"]})
                if response.get("ok") is not True:
                    return False
                checked_at = monotonic()
            return True
        except Exception:
            return False

    if not allowed():
        return "failed", "预约通知授权、企微账号或客户备注无法核对", ""
    if command["kind"] == "appointment_location":
        attachment = command.get("attachment")
        if not isinstance(attachment, dict) or attachment.get("kind") != "location" or attachment.get("account_id") != account:
            return "failed", "预约定位卡配置或账号无法核对", ""
        return _execute_manual_attachment(store, cfg, bridge, command, log_fn, authorize=allowed,
                                          authorize_enter=lambda: allowed(renew=True))

    text = str(command.get("content") or "").strip()
    if not text:
        return "failed", "面试通知正文为空", ""
    wait = cfg["cooldown"] - (time.time() - _last_reply_at)
    if wait > 0:
        time.sleep(wait)
    if not allowed() or not compat.wait_clipboard_writable(timeout=15) or not allowed():
        return "failed", "企微窗口、授权或剪贴板未就绪，面试通知未发送", ""
    _last_reply_at = time.time()
    status, detail, mid = _send_text(store, str(command.get("nickname") or remark), cid, text, route="appointment_notice",
                                     log_fn=log_fn, require_recipient=True, authorize=lambda: allowed(renew=True),
                                     authorize_before_paste=allowed, dispatch_guard=allowed, command_id=command["id"])
    if status == "sent" and mid.startswith(cid + ":") and mid[len(cid) + 1:]:
        return "succeeded", "", mid
    return ("failed" if status in {"failed", "blocked"} else "unknown"), detail, ""


def _execute_appointment_remark(store, cfg, bridge, command, log_fn):
    """Non-action orchestration around the existing remark action. Never retry UI."""
    global _last_reply_at
    payload = json.loads(command.get("content") or "{}")
    account, cid, desired = (str(payload.get(key) or "") for key in ("account_id", "conversation_id", "remark"))
    peer = _recipient_other(account, cid)
    if not peer or str(store.self_id() or "") != account or not desired or len(desired) > 32:
        return "failed", "预约账号或客户身份无法核对", ""
    wait = cfg["cooldown"] - (time.time() - _last_reply_at)
    if wait > 0:
        time.sleep(wait)
    refresh_store(store)
    binding = remote_cfg.recipient_bindings(account).get(cid) if _recipient_binding_enabled else None
    if _recipient_binding_enabled and not remote_cfg.recipient_binding_account_active(account):
        return "failed", "收件人绑定尚未同步", ""
    names = _recipient_names(store)
    term, _ = _resolve_recipient(store, cid, binding, names)
    if not names or not term:
        return "failed", "原客户无法唯一定位，备注未修改", ""
    # Native contact search may return partial matches: do not select the first
    # result when another contact contains the same search phrase.
    contacts, remarks, owners = names
    key = _recipient_key(term)
    for contact in set(contacts) | set(remarks):
        values = (str(contacts.get(contact) or ""), *remarks.get(contact, ()))
        if contact != peer and any(key in _recipient_key(value) for value in values if value):
            return "failed", "搜索结果可能同名，请先人工核对", ""
    if owners.get(_recipient_key(desired), set()) - {peer}:
        return "failed", "新备注已被其他客户使用", ""
    deadline = command.get("lease_until", 0)
    code = quote(bridge.device_code, safe="")
    def authorized():
        return (str(store.self_id() or "") == account and deadline > time.time() * 1000
                and bridge._request("POST", f"/api/v1/bridge/devices/{code}/appointment-check",
                                    {"command_id": command["id"], "lease_token": command["lease_token"]}).get("ok") is True)
    if not authorized():
        return "failed", "预约任务已失效，未执行修改", ""
    def current_remark():
        refresh_store(store)
        if str(store.self_id() or "") != account:
            return None
        current = _recipient_names(store)
        if current is None:
            return None
        values = current[1].get(peer, ())
        return next((value for value in values if value), "")
    if current_remark() != desired:
        if not authorized():
            return "failed", "预约任务已失效，未执行修改", ""
        if _reply_send_window_reason() == "recipient_picker_open":
            return "deferred", "recipient_picker_open", ""
        _last_reply_at = time.time()
        # The action file and its input sequence are unchanged.
        ok, _ = remark_ui.set_remark(term, desired, log=lambda _text: None, user_id=peer)
        if not ok:
            return "unknown", "备注操作结果待核对，未生成群通知", ""
    if current_remark() != desired:
        return "unknown", "目标客户备注未通过读回核验，未生成群通知", ""
    proof = json.dumps({"account_id": account, "conversation_id": cid, "remark": desired}, ensure_ascii=False)
    return "succeeded", "", proof


def pump_commands(
    store: Store,
    cfg: dict,
    *,
    bridge=None,
    wecom_state: str = "online",
    dry: bool = False,
) -> dict:
    """领一条人工指令并用真实键鼠发出（4222 控制台的人工回复/接管）。

    与自动回复的关系（红线）：
    - 和 drain() 跑在同一个线程、同一轮里，天然互斥，不会同时抢键鼠；
    - 复用 `_last_reply_at` 冷却，人工与自动之间也留够间隔；
    - 消息指令只在企微 online 时领——离线领了只能失败，还会把指令锁 60 秒；
    - 登录态下只领刷新二维码指令（kind=refresh_login_qr），不碰消息队列；
    - 未发送的失败回执 failed，执行结果不明确回执 unknown，不自动重发；
    - 自动回复的判定逻辑（知识库、场景、合并）完全不改。

    安全护栏（11-05 事故后补）：键鼠发送靠「搜索会话名 → 回车 → 粘贴」，
    搜索不到目标时焦点会落回当前会话，消息会发给上一个聊天对象。
    所以发送前必须确认目标名在企微会话列表里且不是系统会话；
    发送后再回读解密库，落点不是该 contact_id 就回执 unknown，待人工核对。
    """
    global _last_reply_at, _last_error, _last_claim_at, _last_pump_log_at, _last_ghost_cleanup_at, _last_ghost_cleanup_at
    stats = {"claimed": 0, "sent": 0, "failed": 0}

    observing = dry or cfg.get("dry_run")
    if bridge is None or not getattr(bridge, "enabled", False):
        return stats
    # 观察模式只允许在登录窗口领取刷新指令，不能顺带处理业务回执或操作其他窗口。
    if observing and wecom_state != "login_required":
        return stats
    if not observing and not flush_manual_receipts(bridge):
        return stats
    # 登录态（login_required 等）消息发不出去，但网页可能刚点了「刷新二维码」。
    # 这时只领 refresh_login_qr，绝不碰消息队列——领了也发不出去，还会白占
    # 60 秒租约，把真实待发消息一直往后推。
    now = time.time()
    if now - _last_claim_at < CLAIM_INTERVAL:
        return stats
    _last_claim_at = now
    # 分三种情况领指令（2026-11-26）：
    # 1. 未登录企微 → 只能刷二维码。设置备注要操作窗口，没登录根本做不了，
    #    领了也只会回执失败、白占 60 秒租约。
    # 2. 已登录但发送未就绪（窗口黑掉 / 最小化 / 桌面不可用）→ 只领 set_remark。
    #    改备注是点通讯录，remark.py 会自己抢前台并还原窗口，不依赖发送就绪；
    #    用「发送就绪」当门槛会让备注永久卡在队列里，网页上点了没反应。
    # 3. 正常 → 领消息，和原来一致。
    login_blocked = wecom_state != "online"
    window_reason = "ready" if login_blocked else _reply_send_window_reason()
    if window_reason == "recipient_picker_open":
        return stats
    send_blocked = window_reason != "ready"
    refresh_only = login_blocked or send_blocked
    only_kind = "refresh_login_qr" if login_blocked else ("set_remark" if send_blocked else "")

    try:
        if not only_kind and isinstance(bridge, agent_client.BridgeClient):
            code = quote(bridge.device_code, safe="")
            defer = "&interview_followup=1" + ("&defer_recontact=1" if _recontact_main_busy() else "")
            response = bridge._request("POST", f"/api/v1/bridge/devices/{code}/claim?recontact=1&appointment=2{defer}&manual_attachment=1&recovery_anchor=1", {})
            command = response.get("command")
        else:
            command = bridge.claim(only=only_kind)
    except Exception as exc:  # noqa: BLE001
        log(f"[指令] 领取失败（忽略）：{agent_client.describe_error(exc)}")
        return stats
    # 5 分钟一条自检：确认指令泵在跑、领的是哪一类、领到没有。
    # 排查「网页点了刷新没反应」时先看这一行，能立刻区分
    # 「客户端没来领」和「领到了但执行失败」。
    # 每 10 分钟清一次残留黑窗口：不清理的话点击会打在黑窗口上（2026-11-25）
    if not observing and now - _last_ghost_cleanup_at >= 600:
        _last_ghost_cleanup_at = now
        hidden = _hide_ghost_windows()
        if hidden:
            log(f"[窗口] 已隐藏 {hidden} 个纯黑的残留企微窗口（切换账号遗留）",
                level="warning", scope="manual")
    if now - _last_pump_log_at >= 300:
        _last_pump_log_at = now
        log(f"[指令] 泵运行中：wecom={wecom_state} 领取范围={only_kind or '全部'} "
            f"本轮={'领到指令' if command else '队列为空'} "
            f"桥接={'已配置' if getattr(bridge, 'enabled', False) else '未配置'}")
    if not command:
        return stats
    if login_blocked and command.get("kind") != "refresh_login_qr":
        log("[指令] 登录期间收到非刷新指令，拒绝执行", level="warning")
        return stats

    stats["claimed"] = 1
    cmd_id = str(command.get("id") or "")
    lease = str(command.get("lease_token") or "")
    content = (command.get("content") or "").strip()
    name = (command.get("nickname") or "").strip()
    if not cmd_id or not lease:
        return stats

    def mlog(msg: str, *, level: str | None = None, **fields: object) -> None:
        log(msg, level=level, scope="manual", command_id=cmd_id, **fields)

    # ── 刷新登录二维码指令（2026-11-23）────────────────────────────────
    # 网页点「刷新二维码」→ 服务端写 kind=refresh_login_qr → 这里点登录窗的
    # 「刷新」并立即截一帧上传。动作与 login_refresh 的自动刷新完全一致，
    # 只是由指令提前触发；不新增任何键鼠动作类型。
    if str(command.get("kind") or "message") == "refresh_login_qr":
        ok, detail = login_refresh.click_now(log=mlog)
        if ok:
            pushed = login_qr.LoginQrPusher().push_now(bridge, log=mlog)
            if not pushed:
                ok, detail = False, "已点击刷新，但没有截到新的登录窗（可能正在登录中）"
        try:
            # 成功也带上说明：二维码还有效时不会点击（企微没有「刷新」可点），
            # 这句会显示在网页上，避免用户以为「点了刷新却还是同一张码」。
            bridge.receipt(cmd_id, lease, "succeeded" if ok else "failed", "", detail)
        except Exception as exc:  # noqa: BLE001
            mlog(f"[指令] 刷新二维码回执失败：{agent_client.describe_error(exc)}", level="warning")
        mlog(f"[指令] 刷新二维码：{detail}", level="info" if ok else "warning")
        stats["sent" if ok else "failed"] += 1
        return stats

    # ── 设置客户备注指令（2026-11-25）──────────────────────────────────
    # 同名撞车时运营在网页上点「设置备注」→ 服务端写 kind=set_remark →
    # 这里在**同一条指令泵**里执行（和发消息串行，不会抢焦点）。
    # 动作只有「点击 / 快捷键 / 粘贴」三类，执行完回读本地库确认真的写进去了。
    if str(command.get("kind") or "message") == "set_remark":
        try:
            payload = json.loads(content or "{}")
        except Exception:  # noqa: BLE001
            payload = {}
        if not isinstance(payload, dict):
            payload = {}
        conv_id = str(payload.get("conversation_id") or "")
        user_id = str(payload.get("user_id") or "")
        if not user_id and conv_id.startswith("S:"):
            members = conv_id[2:]
            user_id = members.split("_")[-1] if "_" in members else ""
        if _reply_send_window_reason() == "recipient_picker_open":
            try:
                bridge.receipt(cmd_id, lease, "deferred", "", "recipient_picker_open")
            except Exception as exc:
                mlog(f"[指令] 备注延期回执失败：{agent_client.describe_error(exc)}", level="warning")
            return stats
        ok, detail = remark_ui.set_remark(
            str(payload.get("name") or name or ""),
            str(payload.get("remark") or ""),
            log=mlog,
            user_id=user_id,
        )
        # 写完立刻把核验结果报上去，别等客户下一条消息才更新——
        # 原来只有 inbound 时才核验，运营点完按钮界面会一直停在「等待企微核验」。
        if ok and conv_id:
            try:
                account_id = store.self_id() or ""
            except Exception:  # noqa: BLE001
                account_id = ""
            if account_id:
                _queue_recipient_report(account_id, conv_id, "verified", str(payload.get("remark") or ""))
        try:
            bridge.receipt(cmd_id, lease, "succeeded" if ok else "failed", "", detail)
        except Exception as exc:  # noqa: BLE001
            mlog(f"[指令] 设置备注回执失败：{agent_client.describe_error(exc)}", level="warning")
        mlog(f"[指令] 设置备注：{detail}", level="info" if ok else "warning")
        stats["sent" if ok else "failed"] += 1
        return stats

    if refresh_only:
        # 旧服务端不认 only 参数时会把消息指令发过来：未登录不能发，
        # 也不能回执（回执会把它标成失败）。不回执，等 60 秒租约自然回收。
        mlog("[指令] 当前企微窗口不可用于发送，等待消息指令租约回收", level="warning")
        return stats

    try:
        purpose = str(command.get("kind") or "")
        extra = {"purpose": purpose} if purpose in {"appointment_remark", "appointment_notice", "appointment_location", "recontact"} else {}
        if not rlog.begin_manual_command(bridge.base_url, bridge.device_code, cmd_id, lease, **extra):
            mlog(f"[指令] #{cmd_id[:8]} 已有执行记录，本轮不再发送")
            return stats
    except Exception as exc:  # noqa: BLE001
        _last_error = f"人工指令记录写盘失败：{type(exc).__name__}"[:200]
        mlog(f"[指令] {_last_error}；停止该条发送", level="warning")
        stats["failed"] += 1
        return stats
    recontact = command.get("kind") == "recontact"
    if recontact:
        mlog(f"[指令] 复聊发送 #{cmd_id[:8]}")
    else:
        mlog(f"[指令] 人工发送 #{cmd_id[:8]} → {name or '(无昵称)'}：{_redact_text(content, 30)!r}")

    def receipt(status: str, message_id: str = "", *, error: str = "") -> None:
        try:
            rlog.finish_manual_command(bridge.base_url, bridge.device_code, cmd_id, lease, status, message_id, error=error)
        except Exception as exc:  # noqa: BLE001
            mlog(f"    回执 {status} 写盘失败，保留 unknown：{type(exc).__name__}", level="warning")
            return
        flush_manual_receipts(bridge, force=True)

    def stop_if_lease_invalid() -> bool:
        global _last_error
        deadline = command.get("lease_until")
        try:
            valid = type(deadline) in (int, float) and math.isfinite(deadline) and deadline > time.time() * 1000
        except OverflowError:
            valid = False
        if valid:
            return False
        _last_error = "人工指令租约已过期或无效，停止发送并保留 unknown，请人工核对"
        mlog(f"    {_last_error}", level="warning")
        receipt("unknown")
        stats["failed"] += 1
        return True

    # Socket timeouts do not bound a streaming response's total duration.
    if stop_if_lease_invalid():
        return stats

    if command.get("kind") == "appointment_remark":
        try:
            outcome, detail, proof = _execute_appointment_remark(store, cfg, bridge, command, mlog)
        except Exception as exc:
            outcome, detail, proof = "unknown", f"备注执行异常（{type(exc).__name__}），请核对", ""
        # The local journal records the unstarted operation using its existing
        # retryable status, then flush_manual_receipts sends the defer receipt.
        receipt("failed" if outcome == "deferred" else outcome, proof, error=detail)
        if outcome != "deferred":
            stats["sent" if outcome == "succeeded" else "failed"] += 1
        return stats

    if recontact:
        try:
            status, detail, mid = _execute_recontact(store, cfg, bridge, command, mlog)
        except Exception as exc:
            status, detail, mid = "unknown", f"复聊执行异常（{type(exc).__name__}），请核对实际发送", ""
        if detail:
            mlog(f"复聊发送结果：{detail}", level="warning")
        receipt(status, mid, error=detail)
        stats["sent" if status == "succeeded" else "failed"] += 1
        return stats

    if command.get("kind") in {"appointment_notice", "appointment_location"}:
        try:
            status, detail, mid = _execute_appointment_notice(store, cfg, bridge, command, mlog)
        except Exception as exc:
            status, detail, mid = "unknown", f"预约通知执行异常（{type(exc).__name__}），请核对实际发送", ""
        receipt(status, mid, error=detail)
        stats["sent" if status == "succeeded" else "failed"] += 1
        return stats

    if command.get("kind") == "manual_attachment":
        try:
            status, detail, mid = _execute_manual_attachment(store, cfg, bridge, command, mlog)
        except Exception as exc:
            status, detail, mid = "unknown", f"素材执行异常（{type(exc).__name__}），请核对实际发送", ""
        receipt(status, mid, error=detail)
        stats["sent" if status == "succeeded" else "failed"] += 1
        return stats

    if not content or not name:
        mlog("    跳过：指令缺少昵称或内容", level="warning")
        receipt("failed")
        stats["failed"] += 1
        return stats

    # 盲发护栏：目标必须是企微里真实存在的非系统会话，否则键盘搜索落空时
    # 消息会被上一个打开的真实客户收走（11-05 已发生一次）。
    contact_id = str(command.get("contact_id") or "")
    sessions_by_name = _session_index(store)
    names = set(sessions_by_name)
    # 群和个人同一条发送链路，但入队的 contact_id 有两种：真实会话 id（S:/R:），
    # 或者群名（Agent 推群就是这样）。发送前统一换成真实 id——回读落点、回执
    # message_id 都用它；换成 R: 之后系统会话判定也不会再按群名误杀。
    if contact_id and not contact_id.startswith(("S:", "R:")):
        resolved = sessions_by_name.get(name, "")
        if resolved:
            if resolved != contact_id:
                mlog(f"    目标会话「{name}」→ {resolved}")
            contact_id = resolved
    # 换账号护栏（2026-11-24）：企微切过账号后，本地会话表和服务端会话里仍留着
    # 别的账号的会话（实测 Daylan 属于 1688854931904397，当前登录 1688855894882096）。
    # 这类会话在企微里搜不到，回车会落回当前会话，消息直接发给上一个客户——
    # 14:17 实测那条自检消息就落到了「小u」。单聊 id 形如 S:<A>_<B>，自己必在其中
    # 之一；两个 id 都不是自己就说明是别的账号的会话，直接拒绝，不碰窗口。
    me_id = str(store.self_id() or "")
    if me_id and contact_id.startswith("S:"):
        parts = contact_id[2:].split("_")
        if len(parts) >= 2 and parts[0].isdigit() and parts[1].isdigit() and me_id not in parts[:2]:
            mlog(f"    拒绝发送：目标会话属于账号 {parts[0]}/{parts[1]}，当前登录 {me_id}"
                 f"（换账号前的历史会话，企微搜不到会发错人）", level="warning")
            receipt("failed")
            stats["failed"] += 1
            return stats
    if is_system_conv(contact_id, name):
        mlog(f"    拒绝发送：{name} 是系统/官方会话，人工发送不允许", level="warning")
        receipt("failed")
        stats["failed"] += 1
        return stats
    def verify_group() -> bool:
        try:
            stamp = _group_source_stamp(store)
            if stamp is not None and stamp != getattr(store, "_group_source_stamp", None):
                refresh_store(store)
            valid = bool(_group_conversations(store, (contact_id, name)))
        except Exception:
            valid = False
        if not valid:
            mlog("    拒绝发送：本机企微无法唯一核对目标群", level="warning")
            receipt("failed")
            stats["failed"] += 1
        return valid

    if contact_id.startswith("R:"):
        if not verify_group():
            return stats
    elif names and name not in names:
        mlog(f"    拒绝发送：{name} 不在企微会话列表，避免搜索落空后发错人", level="warning")
        receipt("failed")
        stats["failed"] += 1
        return stats
    elif not names:
        # 读不到会话列表就无法确认落点，宁可失败也不能盲发。
        mlog("    拒绝发送：读不到企微会话列表，无法确认目标会话", level="warning")
        receipt("failed")
        stats["failed"] += 1
        return stats

    # 与自动回复共用冷却：同一时间只允许一个发送者，且两条消息之间留间隔。
    # 媒体标记剥离（G2）：人工指令同样支持【图片:x】/【视频:x】，
    # 剥离后的文本才是真正要发的内容（回读比对也用它）。
    try:
        content, cmd_medias = core_send.split_media_marks(content)
    except Exception:  # noqa: BLE001  测试 stub/异常环境回退：按纯文本发
        content, cmd_medias = content, []
    if not content and cmd_medias:
        # 纯媒体指令：没有文本可供回读确认落点，贴完媒体后回执 unknown 待人工核对
        mlog("    纯媒体指令（无文本），贴完媒体后需人工核对落点", level="warning")
        media_attempted = False
        for kind, mname in cmd_medias:
            try:
                media_status, detail_m = _send_media(store, contact_id, mname, lambda s: mlog(f"    {s}"), route="manual")
                if media_status == "blocked":
                    break
                media_attempted = True
                ok_m = media_status == "sent"
                mlog(f"    [媒体] {kind}:{mname} {'成功' if ok_m else '失败'}：{detail_m}",
                     level="info" if ok_m else "warning")
            except Exception as exc:  # noqa: BLE001
                media_attempted = True
                mlog(f"    [媒体] {kind}:{mname} 异常（忽略）：{type(exc).__name__}: {exc}",
                     level="warning")
        receipt("unknown" if media_attempted else "failed")
        stats["failed"] += 1
        return stats
    wait = cfg["cooldown"] - (time.time() - _last_reply_at)
    if wait > 0:
        time.sleep(wait)

    if stop_if_lease_invalid():
        return stats
    clipboard_ready = compat.wait_clipboard_writable(timeout=15)
    if stop_if_lease_invalid():
        return stats
    if not clipboard_ready:
        _last_error = "剪贴板被占用超过 15 秒"
        mlog("    失败：剪贴板被占用（向日葵同步？）", level="warning")
        receipt("failed")
        stats["failed"] += 1
        return stats

    before = _outbound_snapshot(store, contact_id)
    if stop_if_lease_invalid():
        return stats
    if contact_id.startswith("R:") and not verify_group():
        return stats
    if contact_id.startswith("R:") and stop_if_lease_invalid():
        return stats
    # 与自动回复同一口径：按键前更新冷却，失败也算一次企微操作，
    # 不给"失败后立即重试/下一条"留零成本通道。
    _last_reply_at = time.time()
    manual_started = time.time()
    status, detail, message_id = _send_text(
        store, name, contact_id, content, route="manual", command_id=cmd_id,
        readback_before=before, log_fn=lambda s: mlog(f"    {s}"),
    )
    manual_duration = int((time.time() - manual_started) * 1000)
    if status == "sent":
        # Only a verified text landing authorizes its attachments.
        for kind, mname in cmd_medias:
            try:
                media_status, detail_m = _send_media(store, contact_id, mname, lambda s: mlog(f"    {s}"), route="manual")
                if media_status == "blocked":
                    _last_error = detail_m[:200]
                    mlog("    文本已通过回读，附件未执行发送，待核对", level="warning", message_id=message_id)
                    receipt("unknown", message_id)
                    stats["failed"] += 1
                    return stats
                ok_m = media_status == "sent"
                mlog(f"    [媒体] {kind}:{mname} {'已执行发送' if ok_m else '失败'}：{detail_m}",
                     level="info" if ok_m else "warning")
            except Exception as exc:  # noqa: BLE001
                mlog(f"    [媒体] {kind}:{mname} 异常（忽略）：{type(exc).__name__}: {exc}", level="warning")
        _last_reply_at = time.time()
        _last_error = ""
        stats["sent"] += 1
        mlog("    已发送：目标会话中唯一的新消息 ID 已确认",
             message_id=message_id, duration_ms=manual_duration)
        receipt("succeeded", message_id)
    else:
        _last_error = detail[:200]
        stats["failed"] += 1
        mlog(f"    {detail}", level="warning", duration_ms=manual_duration)
        receipt("failed" if status == "blocked" else status)
    return stats


def pump_refresh_only(cfg: dict, bridge, wecom_state: str) -> None:
    """登录前等待循环里的精简指令泵：只领「刷新二维码」。

    为什么单独一个函数：主循环的 pump_safely 依赖 store（消息指令要用它读会话
    名单），而 store 要等企微登录后才能建。但二维码过期恰好只发生在登录前，
    所以这条路上必须有一个不依赖 store 的入口。

    仅在登录窗口领取，返回的指令类型由 pump_commands 再次核对。
    """
    if wecom_state != "login_required":
        return
    try:
        pump_commands(None, cfg, bridge=bridge, wecom_state=wecom_state,
                      dry=bool(cfg.get("dry_run")))
    except Exception as exc:  # noqa: BLE001
        log(f"[指令] 等待登录时领取失败（忽略）：{type(exc).__name__}: {exc}")


def pump_safely(store: Store, cfg: dict, reporter: "Reporter | None", wecom_state: str) -> bool:
    """pump_commands 的安全外壳：任何异常都不许冒泡到主循环。"""
    global _last_pump_entry_at
    try:
        bridge = reporter.bridge if reporter is not None else None
        now = time.time()
        # 60 秒一条入口探针：排查「网页点了刷新没反应」时，第一眼看这里就能
        # 区分是泵没被调用、桥接没配、还是状态判断把消息队列挡了。
        if now - _last_pump_entry_at >= 60:
            _last_pump_entry_at = now
            log(f"[指令] 泵入口 reporter={'有' if reporter is not None else '无'} "
                f"bridge={'有' if bridge is not None else '无'} "
                f"enabled={getattr(bridge, 'enabled', None)} wecom={wecom_state} "
                f"dry={cfg.get('dry_run')}")
        stats = pump_commands(
            store,
            cfg,
            bridge=bridge,
            wecom_state=wecom_state,
            dry=bool(cfg.get("dry_run")),
        )
        return bool(stats["claimed"])
    except Exception as exc:  # noqa: BLE001
        log(f"[指令] 本轮异常（忽略）：{type(exc).__name__}: {exc}")
        return True


def print_history(limit: int = 20) -> None:
    manual = rlog.recent_manual_receipts(limit)
    if manual:
        print("人工回执（执行结果 / 上报状态）：")
        for item in manual:
            print(f"  {item['command_id']} {item['status']} / {item['receipt_state']} {item['error']}")
    recoveries = rlog.recent_reply_recoveries(limit)
    if recoveries:
        print("逐条恢复记录")
        for item in recoveries:
            print(f"  {item['conv_id']} / {item['message_id']}  {item['previous_status']} → {item['outcome']}")
    rows = rlog.recent(limit)
    if not rows:
        print("还没有记录")
        return
    print(f"{'状态':<9}{'收到时间':<18}{'会话':<18}{'内容':<24}回复")
    for r in rows:
        t = time.strftime("%m-%d %H:%M:%S", time.localtime(r["msg_time"] or 0))
        # 不用 ⚠ 这类符号：Windows 控制台默认 GBK，遇到不可编码字符会直接
        # UnicodeEncodeError 中断整条命令（历史列表尤其容易踩到）。
        err = f"  [!] {r['error'][:40]}" if r["error"] and r["status"] != "sent" else ""
        print(f"{r['status']:<9}{t:<18}{(r['conv_name'] or '')[:16]:<18}"
              f"{(r['in_text'] or '')[:20]!r:<24}{r['reply_text'] or '-'}{err}"
              f"  [{r['conv_id']} / {r['message_id']}]")
    print("\n统计:", rlog.stats())


class LoginBridgeClient(agent_client.BridgeClient):
    """Restore the one-time retrieval contract used by the installed login helper."""

    def fetch_verify_code(self) -> dict:
        code = quote(self.device_code, safe="")
        return self._request("GET", f"/api/v1/agent/devices/{code}/verify-code")


def _make_bridge(cfg: dict, device_code: str) -> agent_client.BridgeClient | None:
    """按 config.json 建桥接客户端；没配 bridge_server/bridge_token 就返回 None。"""
    bserver = (cfg.get("bridge_server") or "").strip()
    btoken = (cfg.get("bridge_token") or "").strip()
    if not bserver or not btoken:
        log("[桥接] 未配置 bridge_server / bridge_token，跳过桥接上报")
        return None
    bridge = LoginBridgeClient(bserver, btoken, device_code)
    if not bridge.enabled:
        log("[桥接] device_code 缺失，跳过桥接上报")
        return None
    log(f"[桥接] 目标 {bserver} / device_code={bridge.device_code}")
    return bridge


def _make_reporter(cfg: dict, store: Store) -> Reporter | None:
    """按 config.json 建心跳/上报器；没配 server/device_token 就返回 None。

    注意：Reporter 只发 HTTP，任何失败都不会影响下面的发送逻辑。
    """
    server = (cfg.get("server") or "").strip()
    token = (cfg.get("device_token") or "").strip()
    code = resolve_device_code(cfg)
    api = None
    if server and token:
        api = agent_client.AgentClient(server, token, device_code=code)
    bridge = _make_bridge(cfg, code)
    # 云端部署只走桥接（bridge_server 指向隧道），没有 server/device_token——
    # 此时也要建 Reporter，否则桥接心跳和消息上报永远不会跑。
    if api is None and bridge is None:
        log("[心跳] 未配置 server/device_token 与桥接，心跳和上报全部跳过")
        return None
    if api is None:
        log("[心跳] 未配置 server / device_token：跳过服务端心跳与上报，仅桥接心跳")
    rep = Reporter(api, store, device_code=code, bridge=bridge, cfg=cfg)
    if rep.device_code:
        log(f"[心跳] 目标 {server} / device_code={rep.device_code}")
    else:
        log(
            "[心跳] 没有 device_code：config.json 加 \"device_code\"、"
            "或传 --device-code、或设环境变量 AGENT_DEVICE_CODE（上报不受影响）"
        )
    return rep


def ensure_registration(cfg: dict, cfg_path: Path | None = None) -> dict:
    """缺 token 时自动注册（方案 A），并把结果写回 config.json。

    只在「配了 register_key 且 token 缺失」时才联网，已有 token 的机器启动
    路径与以前完全一致——不让自注册影响到正在跑的客户端。
    任何失败都只打日志不抛异常：注册是便利，不是可用性的前提。
    """
    key = (cfg.get("register_key") or "").strip()
    if not key:
        return cfg
    server = (cfg.get("server") or "").strip()
    bridge_server = (cfg.get("bridge_server") or "").strip()
    has_token = bool((cfg.get("device_token") or "").strip())
    has_bridge = bool((cfg.get("bridge_token") or "").strip())
    if has_token and (has_bridge or not bridge_server):
        return cfg
    code = (cfg.get("device_code") or "").strip() or agent_register.derive_device_code()
    name = (cfg.get("device_name") or "").strip()
    try:
        obtained = agent_register.register(server, key, code, name, bridge_server)
    except (ValueError, OSError) as exc:
        log(f"[注册] 失败：{exc}")
        return cfg
    if not obtained:
        log("[注册] 服务端未返回 token（自注册可能未开启）")
        return cfg
    obtained.setdefault("device_code", code)
    cfg.update(obtained)
    try:
        agent_register.write_back(cfg_path or (ROOT / "config.json"), obtained)
        log(f"[注册] 完成 device_code={code}，已写回 config.json")
    except OSError as exc:
        log(f"[注册] 拿到 token 但写回失败：{exc}")
    return cfg


def load_config(args: argparse.Namespace, config_path: Path | None = None) -> dict:
    """Apply defaults, file settings, then explicitly supplied CLI options."""
    cfg = dict(DEFAULTS, dry_run=False)
    cfg_path = config_path if config_path is not None else ROOT / "config.json"
    if cfg_path.exists():
        try:
            file_cfg = json.loads(cfg_path.read_text(encoding="utf-8"))
        except (OSError, ValueError) as exc:
            raise ValueError("config.json could not be read; refusing to send") from exc
        if not isinstance(file_cfg, dict):
            raise ValueError("config.json must contain an object")
        for key in (*DEFAULTS, "dry_run"):
            if key in file_cfg:
                cfg[key] = file_cfg[key]
        for flag in ("verify_direct_chat_heading", "verify_recipient_ocr", "enable_recipient_binding"):
            if flag in file_cfg:
                if type(file_cfg[flag]) is not bool:
                    raise ValueError(f"{flag} must be true or false")
                cfg[flag] = file_cfg[flag]
        if "interval" not in file_cfg and "interval_seconds" in file_cfg:
            cfg["interval"] = file_cfg["interval_seconds"]
        for key in ("server", "device_token", "device_code", "bridge_server", "bridge_token"):
            value = file_cfg.get(key, "")
            if not isinstance(value, str):
                raise ValueError(f"{key} must be a string")
            cfg[key] = value.strip()

    for key, value in vars(args).items():
        if key in DEFAULTS or key == "device_code":
            cfg[key] = value.strip() if key == "device_code" else value
    if getattr(args, "dry", False):
        cfg["dry_run"] = True
    if not isinstance(cfg["dry_run"], bool):
        raise ValueError("dry_run must be true or false")
    if not isinstance(cfg["data_dir"], str):
        raise ValueError("data_dir must be a string")
    cfg["data_dir"] = cfg["data_dir"].strip()
    for key in ("target", "reply_first", "reply_next"):
        if not isinstance(cfg[key], str) or not cfg[key].strip():
            raise ValueError(f"{key} must be a nonempty string")
    for key in ("interval", "cooldown", "backfill_hours"):
        value = cfg[key]
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            raise ValueError(f"{key} must be a number")
        if not math.isfinite(value) or value < 0 or (key == "interval" and value == 0):
            raise ValueError(f"{key} has an invalid duration")
    if cfg["brain"] is not None and not isinstance(cfg["brain"], dict):
        raise ValueError("brain must contain an object")
    bcfg = cfg.get("brain") or {}
    if bcfg and bcfg.get("mode") not in ("agent", "fixed"):
        raise ValueError("brain.mode must be agent or fixed")
    return cfg


def configured_data_dir(cfg: dict, *, require_files: bool = True) -> Path | None:
    value = cfg["data_dir"]
    if not value:
        return None
    directory = Path(value)
    if not directory.is_absolute():
        raise ValueError("data_dir must be an absolute path")
    if require_files:
        try:
            if not directory.is_dir() or not all((directory / name).is_file() for name in ("message.db", "session.db")):
                raise ValueError("data_dir must contain message.db and session.db")
        except OSError as exc:
            raise ValueError("data_dir could not be inspected") from exc
    return directory


# 单实例锁：两个进程同时跑会同时抢前台、同时发消息，客户收到重复回复。
# 2026-11-07 实测出现过。用命名互斥体，进程退出时由系统释放。
#
# 2026-11-14 修正：原来只在 --watch 时加锁，但不带 --watch 的默认模式同样会
# 调 drain() + pump_safely() 真正发消息，所以「开着一个常驻 + 误点一次快捷方式」
# 就会出现两个进程同时回。现在改成「只要会发消息就必须过这把锁」，
# 只排除 --list / --reset 这类完全不碰键鼠的一次性命令。
MUTEX_NAME = "Global\\CityRecruitAutopilot"
_mutex_handle = None
_mutex_owner_pid = 0


def acquire_single_instance() -> bool:
    """拿到进程锁返回 True；已有实例在跑返回 False。

    注意失败关闭：拿不到句柄时返回 False（拒绝启动），而不是放行。
    放行等于在系统异常时允许双开，而双开的代价是客户收到重复回复。

    同一进程内重复调用直接返回 True。命名互斥体归「进程」所有，而模块可能被
    重新加载（测试用 load_autopilot 反复 import、将来做重启逻辑也一样）：
    重载会把模块级全局变量清空，但内核里的互斥体还握在本进程手上。所以归属
    记录挂在 sys 上（进程内单例，不随模块重载丢失），而不是只放模块全局。
    """
    global _mutex_handle, _mutex_owner_pid
    pid = os.getpid()
    claim_key = f"_cityrecruit_mutex_owner::{MUTEX_NAME}"
    if getattr(sys, claim_key, 0) == pid:
        return True
    if _mutex_handle and _mutex_owner_pid == pid:
        return True
    # 命名互斥体是 Windows 机制。非 Windows（CI / Linux 服务端）没有可争用的客户端，
    # 直接放行；「失败关闭」只在 Windows 上生效，生产行为不变。
    if sys.platform != "win32":
        return True
    try:
        kernel32 = ctypes.windll.kernel32
        ERROR_ALREADY_EXISTS = 183
        handle = kernel32.CreateMutexW(None, True, MUTEX_NAME)
        if not handle:
            return False
        if kernel32.GetLastError() == ERROR_ALREADY_EXISTS:
            kernel32.CloseHandle(handle)
            return False
        _mutex_handle = handle
        _mutex_owner_pid = pid
        setattr(sys, claim_key, pid)
        return True
    except Exception:  # noqa: BLE001
        # Windows 上互斥体建不出来（极端环境）：宁可拦住，也不要冒双开的风险
        return False


def release_single_instance() -> None:
    """释放进程锁（进程退出时系统也会释放，这里用于同进程内的显式收尾）。"""
    global _mutex_handle, _mutex_owner_pid
    if _mutex_handle:
        try:
            ctypes.windll.kernel32.CloseHandle(_mutex_handle)
        except Exception:  # noqa: BLE001
            pass
    _mutex_handle = None
    _mutex_owner_pid = 0
    claim_key = f"_cityrecruit_mutex_owner::{MUTEX_NAME}"
    if hasattr(sys, claim_key):
        delattr(sys, claim_key)


def main() -> int:
    try:  # 日志/控制台 GBK 容错：emoji 一律 replace，绝不因日志崩业务
        sys.stdout.reconfigure(errors="replace")
    except Exception:  # noqa: BLE001
        pass
    ap = argparse.ArgumentParser(description="企业微信自动回复（队列 + 回复历史）")
    ap.add_argument("--target", default=argparse.SUPPRESS, help="all 或某个会话名")
    ap.add_argument("--data-dir", default=argparse.SUPPRESS, help="企微 Data 目录绝对路径，覆盖 config.json")
    ap.add_argument("--reply-first", default=argparse.SUPPRESS)
    ap.add_argument("--reply-next", default=argparse.SUPPRESS)
    ap.add_argument("--interval", type=float, default=argparse.SUPPRESS)
    ap.add_argument("--cooldown", type=float, default=argparse.SUPPRESS)
    ap.add_argument("--backfill-hours", type=float, default=argparse.SUPPRESS)
    ap.add_argument("--once", action="store_true")
    ap.add_argument("--watch", action="store_true")
    ap.add_argument("--dry", action="store_true", help="只登记不发送")
    ap.add_argument("--list", nargs="?", const=20, type=int, metavar="LIMIT", help="打印回复历史（默认 20 条）")
    ap.add_argument("--reset", action="store_true", help="把待发/失败的条目全部作废")
    ap.add_argument("--retry-held", action="store_true", help="重新排队生成回复前就暂停的 Agent 记录")
    ap.add_argument("--retry-message", nargs=2, metavar=("CONV_ID", "MESSAGE_ID"), help="登记单条消息恢复")
    ap.add_argument("--verified-unsent", action="store_true", help="已核对企微记录，确认可恢复该条")
    ap.add_argument("--title-recovery", action="store_true", help="仅恢复写入前的聊天标题核验失败")
    ap.add_argument("--legacy-sent", action="store_true", help="账本旧版已发记录经人工确认有误")
    ap.add_argument("--reason", help="单条恢复的核对说明")
    ap.add_argument("--flush-receipts", action="store_true", help="仅补传人工回执后退出，不操作企微")
    ap.add_argument("--device-code", default=argparse.SUPPRESS, help="设备编号，覆盖 config.json（心跳路径参数）")
    args = ap.parse_args()
    if args.list is not None and args.list < 1:
        ap.error("--list 条数必须大于零")
    if args.retry_message:
        if not args.verified_unsent or not (args.reason or "").strip():
            ap.error("--retry-message 需要 --verified-unsent 和 --reason")
        if args.title_recovery and args.legacy_sent:
            ap.error("--title-recovery 与 --legacy-sent 不能同时使用")
        if any((args.list, args.reset, args.retry_held, args.flush_receipts, args.once, args.watch, args.dry)):
            ap.error("--retry-message 必须单独执行")
        conv_id, message_id = (value.strip() for value in args.retry_message)
        if not conv_id or not message_id:
            ap.error("会话编号和消息编号不能为空")
        rlog.init()
        result = rlog.queue_reply_recovery(conv_id, message_id, reason=args.reason,
                                           operator=getpass.getuser(), legacy_sent=args.legacy_sent,
                                           title_recovery=args.title_recovery)
        messages = {
            "queued": "消息已重新排队，等待客户端处理",
            "already_queued": "这条消息已在恢复队列",
            "in_progress": "这条消息还在发送中或等待客户端确认上次中断",
            "partial": "已有部分内容发出，请人工补齐缺失部分",
            "not_found": "本机账本中找不到这条消息",
            "not_eligible": "这条消息的状态不符合所选恢复方式，请核对企微出站和账本",
            "superseded": "该会话已有更新的客户消息",
            "welcome_pending": "该会话的首句发送仍待核对",
        }
        log(messages[result], scope="send", event="reply_recovery_request", outcome=result,
            conv_id=conv_id, message_id=message_id)
        return 0 if result in ("queued", "already_queued") else 1
    if args.verified_unsent or args.title_recovery or args.legacy_sent or args.reason is not None:
        ap.error("恢复选项仅用于 --retry-message")

    # 单实例：只要这次运行会碰企微（发消息 / 抢前台），就必须过同一把锁。
    # 这些命令不发送、不按键鼠，允许并行：
    #   --list / --reset            纯本地读/改回复历史
    #   --retry-held                只把暂停记录重新入队，不发送
    #   --flush-receipts            只补传人工回执，不操作企微
    local_only = args.list or args.reset or args.retry_held or args.flush_receipts
    if not local_only and not acquire_single_instance():
        log("已有客户端实例在运行，本进程退出（避免两个进程同时发消息）")
        return 0

    try:
        cfg = load_config(args)
    except ValueError as exc:
        log(f"Configuration error: {exc}")
        return 2

    # 自注册只读配置、只发 HTTP，不影响下面的发送逻辑；失败了就按原样继续。
    cfg = ensure_registration(cfg, ROOT / "config.json")

    rlog.init()
    if not local_only and not cfg["dry_run"]:
        rlog.recover_interrupted_replies()
    # 媒体目录每次启动确保存在（G2：C:\agent\media，不存在即创建）
    try:
        core_send.ensure_media_dir()
        log(f"媒体目录 {core_send.media_dir()} 就绪")
    except Exception as exc:  # noqa: BLE001
        log(f"[媒体] 目录初始化失败（忽略）：{type(exc).__name__}: {exc}")
    if args.flush_receipts:
        if cfg["dry_run"]:
            log("DRY-RUN，未补传回执")
            return 0
        bridge = _make_bridge(cfg, resolve_device_code(cfg))
        if bridge is None:
            return 2
        complete = flush_manual_receipts(bridge, force=True)
        counts = rlog.manual_receipt_counts(bridge.base_url, bridge.device_code)
        log(f"人工回执：{counts}")
        return 0 if complete and not counts.get("pending") and not counts.get("rejected") else 1

    global _brain, _guard_recipient, _recipient_binding_enabled, _recipient_ocr_enabled
    _guard_recipient = cfg.get("verify_direct_chat_heading", False)
    # 2026-12-08：标题 OCR 整条路线废弃，配置项 verify_recipient_ocr 保留但不生效。
    # 见 docs/收件人核验-OCR路线废弃-20261208.md：服务器接受这个字段、客户端照常上报，
    # 但两边都不据此做任何判定。写死 False 而不是 `and False` 是为了让所有
    # `if _recipient_ocr_enabled:` 分支在字节码层面直接走空路径。
    _recipient_ocr_enabled = False
    _recipient_binding_enabled = bool(cfg.get("enable_recipient_binding") and
                                      cfg.get("bridge_server") and cfg.get("bridge_token"))
    _brain = build_brain(cfg, log)
    cfg["_reply_mode_enabled"] = bool(_brain is not None and hasattr(_brain, "sync_reply_mode"))

    if args.retry_held:
        log(f"生成前暂停的 Agent 记录重新入队 {rlog.retry_held()} 条")
        return 0

    if args.list:
        print_history(args.list)
        return 0

    write_client_state("starting", detail="正在检查企业微信登录状态")
    try:
        # Validate the shape of an explicit path now, but defer file existence
        # until after the login probe.  A logged-out WXWork may not have opened
        # its database files yet; that must still reach the QR wait state.
        data_dir = configured_data_dir(cfg, require_files=False)
    except ValueError as exc:
        write_client_state("failed", detail="配置中的企业微信数据目录不可用", error=str(exc))
        log(f"Configuration error: {exc}")
        return 2

    # Establish QR/code handling before Store.refresh().  Database key
    # extraction is allowed to fail while WXWork is still on its login page;
    # that must not prevent the QR from reaching the web console.
    remote_client = _make_bridge(cfg, resolve_device_code(cfg))
    runtime_bridge = _make_bridge(cfg, resolve_device_code(cfg))
    runtime_heartbeat = RuntimeHeartbeat(runtime_bridge) if runtime_bridge is not None else None
    if runtime_heartbeat is not None:
        runtime_bridge.timeout = min(runtime_bridge.timeout, 5)
        runtime_heartbeat.start()
    qr_pusher = login_qr.LoginQrPusher()
    code_fetcher = login_code.LoginCodeFetcher()

    def probe_wecom(state: str) -> None:
        log(f"[自检] 企微状态 {state}（{WECOM_STATE_TEXT.get(state, '未知')}）")
        login_watch.alert_login_required(state, log=log)
        login_refresh.maybe_refresh_expired_qr(log=log)
        qr_state = "login_required" if _consecutive_send_failures >= 2 else state
        qr_pusher.tick(qr_state, remote_client, log=log)
        code_fetcher.tick(state, remote_client, log=log)
        if runtime_heartbeat is not None and state != "online":
            runtime_heartbeat.observe(state, reason="wechat_login" if state == "login_required" else "starting")

    def wait_for_login(state: str, expected: str | None, directory: Path | None) -> str:
        # 此期间不运行旧 Store 的扫描、上报、流程或消息队列。空账号心跳保留服务端原绑定。
        while True:
            probe_wecom(state)
            if state == "online":
                if expected is None:
                    # 冷启动时从现有设备配置取上次登录的账号。请求失败不能当成首次绑定。
                    remote = remote_client.fetch_config() if remote_client else {}
                    if remote is not None:
                        expected = str(remote.get("recipient_bindings_account_id") or "")
                matched, other = _login_identity(expected, directory) if expected else (False, "")
                if expected == "" or matched:
                    return expected
                detail = "企微身份冲突，请切回原绑定企业和账号" if other else "等待核对设备绑定"
                state = "unknown"
                if runtime_heartbeat is not None:
                    if other:
                        runtime_heartbeat.observe(state, reason="identity_conflict", observed_account=other)
                    else:
                        runtime_heartbeat.observe(state, reason="wechat_unavailable")
            else:
                detail = "等待扫码登录企业微信" if state == "login_required" else "等待打开企业微信"
            status = "waiting_login" if state == "login_required" else "waiting_wecom"
            write_client_state(status, detail=detail, wecom_state=state)
            _check_reply_mode(state)
            pump_refresh_only(cfg, remote_client, state)
            time.sleep(cfg["interval"])
            state = detect_wecom_state()

    wecom_state = detect_wecom_state()
    expected_account = ""
    if args.watch and (wecom_state != "online" or remote_client is not None):
        try:
            expected_account = wait_for_login(wecom_state, None, data_dir)
            wecom_state = "online"
        except KeyboardInterrupt:
            write_client_state("stopped", detail="用户停止启动")
            return 0
    else:
        probe_wecom(wecom_state)
        if wecom_state == "online" and remote_client is not None and not cfg.get("dry_run"):
            remote = remote_client.fetch_config()
            if remote is None:
                write_client_state("waiting_wecom", detail="等待核对设备绑定")
                return ACCOUNT_SWITCH_EXIT_CODE
            expected_account = str(remote.get("recipient_bindings_account_id") or "")
        if wecom_state != "online":
            status = "waiting_login" if wecom_state == "login_required" else "waiting_wecom"
            detail = "等待扫码登录企业微信" if wecom_state == "login_required" else "等待打开企业微信"
            write_client_state(status, detail=detail, wecom_state=wecom_state)
            log(detail)
            return 0

    try:
        data_dir = configured_data_dir(cfg)
    except ValueError as exc:
        write_client_state("failed", detail="企业微信数据库文件不可用", wecom_state=wecom_state, error=str(exc))
        log(f"Configuration error: {exc}")
        return 2
    write_client_state("initializing", detail="企业微信已登录，正在初始化本地数据库", wecom_state=wecom_state)
    store = Store(data_dir=data_dir) if data_dir is not None else Store()
    if not store.data_dir:
        detail = "没找到企业微信数据目录"
        write_client_state("failed", detail=detail, wecom_state=wecom_state, error=detail)
        log(detail)
        return 1
    log(f"数据目录 {store.data_dir}")
    scope = "全部会话（排除系统会话）" if cfg["target"] == "all" else f"仅 {cfg['target']!r}"
    log(f"监听范围 {scope} / 首次 {cfg['reply_first']!r} · 后续 {cfg['reply_next']!r} / "
        f"冷却 {cfg['cooldown']}s" + (" / DRY-RUN" if cfg["dry_run"] else ""))

    try:
        last_sig = wal_signature(store.data_dir)
        refresh_store(store)
    except Exception as exc:  # noqa: BLE001
        detail = f"数据库初始化失败：{type(exc).__name__}: {exc}"
        write_client_state("failed", detail=detail, wecom_state=wecom_state, error=str(exc))
        log(detail)
        traceback.print_exc(limit=2)
        return 1

    if expected_account and not _opening_account_matches(store, expected_account):
        if runtime_heartbeat is not None:
            runtime_heartbeat.observe("unknown", reason="identity_conflict", observed_account=_recipient_account(store))
        write_client_state("stopped", detail="企微账号与原绑定不一致，请核对后重新启动")
        return ACCOUNT_SWITCH_EXIT_CODE

    if args.reset:
        n = 0
        for it in rlog.pending(include_failed=True, limit=5000):
            rlog.mark_skipped(it["message_id"], it["conv_id"], "手动 reset")
            n += 1
        log(f"已作废 {n} 条待发/失败记录")
        print_history(12)
        return 0

    bootstrap(store, cfg)
    st = rlog.stats()
    log(f"回复记录：{st}")
    leftover = st.get("pending", 0) + st.get("failed", 0)
    if leftover:
        log(f"有 {leftover} 条待补发（含上次失败/未发的），本轮会处理")

    reporter = _make_reporter(cfg, store)
    if reporter is not None:
        reporter.runtime_heartbeat = runtime_heartbeat

    picker_since = None

    def reception_ready(state: str) -> bool:
        nonlocal picker_since
        allowed = _check_reply_mode(state, reporter)
        window_reason = _reply_send_window_reason() if state == "online" and not cfg.get("dry_run") else "ready"
        if window_reason == "recipient_picker_open" and picker_since is None:
            picker_since = time.monotonic()
            log("[接待] 企微选人窗口占用，保留队列，等待窗口解除", level="warning")
        elif picker_since is not None and window_reason == "ready" and state == "online":
            if not original_account or not _opening_account_matches(store, original_account):
                return False
            _flow_reconcile(cfg)
            store._next_opening_audit = 0
            picker_since = None
        if runtime_heartbeat is not None:
            mode = getattr(_brain, "reply_mode_status", {})
            issue = mode.get("local_issue", "") if isinstance(mode, dict) else ""
            if state == "login_required":
                reason = "wechat_login"
            elif state != "online":
                reason = "wechat_unavailable"
            elif issue == "auth":
                reason = "authorization"
            elif not _reply_desktop_active():
                reason = "desktop_unavailable"
            elif window_reason == "recipient_picker_open":
                reason = window_reason
            elif _llm_balance_exhausted():
                # 模型欠费：发送链路是好的，卡在生成这一步，单独报出来
                reason = "llm_balance"
            elif allowed and not cfg.get("dry_run"):
                reason = window_reason
                if reason == "ready" and _consecutive_send_failures:
                    reason = "auto_send_failed"
            else:
                reason = "reply_paused"
            runtime_heartbeat.observe(state, str(store.self_id() or ""), reason, reporter)
        return allowed and picker_since is None

    # 远端配置（Node 4222 下发）：启动拉一次，成功则合并运行参数并缓存
    # config.remote.json；拉不到时 RemoteConfig 内部用缓存兜底，只记一行日志。
    # cfg 是全局共享字典，interval/cooldown 在主循环下一轮即时生效。
    remote_client = reporter.bridge if reporter is not None else _make_bridge(cfg, resolve_device_code(cfg))
    if remote_client is not None:
        remote = remote_cfg.RemoteConfig(remote_client, log_fn=log)
        remote.sync(cfg)
        if reporter is not None:
            reporter.remote_config = remote

    # 流程状态先对账，再开始扫描；未知发送结果永不自动重放。
    try:
        _flow_reconcile(cfg)
    except Exception as exc:  # noqa: BLE001
        log(f"[流程状态] 启动对账失败：{exc}", level="warning")

    original_account = expected_account or _recipient_account(store)

    def process_round(ready: bool):
        # Scheduled work gets one chance before address-book greetings. Never pump
        # twice or start another desktop delivery after this round used the sender.
        scheduled = False
        before = _last_reply_at

        def run_scheduled():
            nonlocal scheduled
            scheduled = True
            if ready and reception_ready(wecom_state):
                _flow_tick(store, cfg, wecom_state)
            if picker_since is not None or _last_reply_at != before:
                return True
            return pump_safely(store, cfg, reporter, wecom_state)

        result = {"waiting_reply_mode": True}
        if ready:
            result = drain(store, cfg, dry=cfg["dry_run"], wecom_state=wecom_state,
                           before_contacts=run_scheduled)
        if not scheduled and _last_reply_at == before:
            run_scheduled()
        return result

    if not args.watch:
        write_client_state("ready", detail="数据库初始化完成，可处理消息", wecom_state=wecom_state)
        if reporter is not None:
            reporter.tick(wecom_state, pending_count(), force=True)
        ready = reception_ready(wecom_state)
        scan_added_contacts(store, cfg)
        scan(store, cfg)
        result = process_round(ready)
        _flow_report(cfg)
        if reporter is not None:
            reporter.wait(25)  # 等心跳/上报发完再退出，最多 25 秒
        log(f"本轮完成：{result}")
        print_history(10)
        return 0

    write_client_state("ready", detail="数据库初始化完成，可处理消息", wecom_state=wecom_state)
    ready = reception_ready(wecom_state)
    scan_added_contacts(store, cfg)
    scan(store, cfg)
    process_round(ready)
    _flow_report(cfg)
    log("开始监听（Ctrl+C 退出）")
    awaiting_login = False
    while True:
        try:
            time.sleep(cfg["interval"])
            state = detect_wecom_state()
            # 退登时旧目录不再写入，最新修改的目录可能属于其他账号。
            # 保留当前进程提供扫码服务，核对原账号后才允许恢复业务。
            if (state in ("login_required", "not_running", "unknown") or awaiting_login
                    or (state == "online" and original_account
                        and not _login_identity(original_account, store.data_dir)[0])):
                awaiting_login = True
                wecom_state = "login_required"
                expected = wait_for_login(state, original_account or None, store.data_dir)
                refresh_store(store)
                original_account = original_account or expected or _recipient_account(store)
                if not original_account or not _opening_account_matches(store, original_account):
                    continue
                state = detect_wecom_state()
                if state != "online":
                    continue
                awaiting_login = False
            if not original_account and data_dir is None:
                switched = account_switched(store.data_dir)
                if switched is not None:
                    log(
                        f"[账号] 企微账号目录已变化：{store.data_dir} → {switched}；"
                        "本进程退出，由计划任务重启并重新解析"
                    )
                    write_client_state("stopped", detail="检测到企微账号变化，请核对后重新启动")
                    return ACCOUNT_SWITCH_EXIT_CODE
            if state != wecom_state:
                log(
                    f"[自检] 企微状态 {wecom_state} → {state}"
                    f"（{WECOM_STATE_TEXT.get(state, '未知')}）"
                )
                if state == "online":
                    _flow_reconcile(cfg)
                wecom_state = state
                if state == "online":
                    write_client_state("ready", detail="数据库初始化完成，可处理消息", wecom_state=state)
                else:
                    waiting_status = "waiting_login" if state == "login_required" else "waiting_wecom"
                    waiting_detail = "等待扫码登录企业微信" if waiting_status == "waiting_login" else "等待打开企业微信"
                    write_client_state(waiting_status, detail=waiting_detail, wecom_state=state)
            # 掉登录时把企微窗口拉到前台并提示扫码（内部有 120s 冷却，非登录态不动作）
            login_watch.alert_login_required(wecom_state, log=log)
            # 登录码过期自动点「刷新」（定位窗口→相对坐标点击→截图验证），
            # 仅未登录登录窗口、线程化不阻塞；用户 2026-11-18 明确确认。
            login_refresh.maybe_refresh_expired_qr(log=log)
            # 掉登录时把扫码窗截图传到网页（内部约 30s 一次；恢复后自动清除旧图）
            # 推码状态降级：主窗原地变登录页时 detect 仍报 online（类名不变），
            # 但发送连续失败（焦点校验不过）= 实际未登录——降级触发推码。
            qr_state = "login_required" if _consecutive_send_failures >= 2 else wecom_state
            qr_pusher.tick(qr_state, remote_client, log=log)
            code_fetcher.tick(wecom_state, remote_client, log=log)
            if runtime_heartbeat is not None and wecom_state != "online":
                runtime_heartbeat.observe(wecom_state, str(store.self_id() or ""),
                                          "wechat_login" if wecom_state == "login_required" else "wechat_unavailable",
                                          reporter)
            sig = wal_signature(store.data_dir)
            if sig != last_sig:
                refresh_store(store)
                last_sig = sig
            if original_account and _recipient_account(store) != original_account:
                awaiting_login = True
                if runtime_heartbeat is not None:
                    runtime_heartbeat.observe("unknown", reason="identity_conflict", observed_account=_recipient_account(store))
                continue
            if reporter is not None:
                reporter.tick(wecom_state, pending_count())
            ready = reception_ready(wecom_state)
            n = scan_added_contacts(store, cfg)
            n += scan(store, cfg)
            if n:
                log(f"新登记 {n} 条")
            process_round(ready)
            _flow_report(cfg)
            if ready and not cfg["dry_run"]:
                account = _recipient_account(store)
                if account:
                    _report_opening_followups(store, account)
        except KeyboardInterrupt:
            log("已停止")
            write_client_state("stopped", detail="用户停止自动回复", wecom_state=wecom_state)
            return 0
        except Exception as exc:  # noqa: BLE001
            log(f"本轮失败：{type(exc).__name__}: {exc}")
            traceback.print_exc(limit=2)
            time.sleep(cfg["interval"])


if __name__ == "__main__":
    sys.exit(main())
