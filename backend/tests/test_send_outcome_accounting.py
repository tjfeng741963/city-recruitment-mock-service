"""发送结果记账与节流（agent/autopilot.py drain + agent/reply_store.py）。

2026-11-16 事故回归：
1. 失败"零成本"立即重试下一个会话 → 3 秒连发 3 个客户 → 触发风控掉登录。
   修复：冷却在按键前更新，成败都消耗；连续失败退避最多 4 倍。
2. "已发送但回读失败"被记成 sent：可能静默丢失。修复：新增 unknown 态，
   不参与自动补发，人工核对后逐条重新入队。
"""

from __future__ import annotations

import importlib.util
import sqlite3
from pathlib import Path
from unittest.mock import MagicMock

import pytest

from tests import agent_loader
from tests.agent_loader import load_autopilot, stub_text_readback


@pytest.fixture
def agent(tmp_path, monkeypatch):
    module = load_autopilot()
    stub_text_readback(module, monkeypatch)
    spec = importlib.util.spec_from_file_location(
        "isolated_reply_store",
        Path(module.__file__).with_name("reply_store.py"),
    )
    records = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(records)
    records.DB_PATH = tmp_path / "reply_log.db"
    records.init()
    records.record_incoming({
        "id": 10, "conv_id": "S:customer", "conv_name": "Customer",
        "text": "salary?", "type": 2, "time": 100,
    })
    monkeypatch.setattr(module, "rlog", records)
    module._brain = MagicMock()
    module._brain.chat.return_value = {"ok": True, "parts": ["hi"], "medias": [], "scene": "Agent", "detail": "ok"}
    module._brain.opening.return_value = {"ok": False, "items": [], "detail": "no opening"}
    module._last_reply_at = 0
    module._consecutive_send_failures = 0
    return module


CFG = {"cooldown": 0, "reply_first": "1", "reply_next": "233", "brain": {"mode": "agent"}}


def _status_of(records):
    rows = records.recent(5)
    return {r["message_id"]: r["status"] for r in rows}.get("10")


def test_send_failure_consumes_cooldown_and_counts_backoff(agent):
    agent.core_send.send.return_value = {"ok": False, "detail": "抢不到前台，已中止"}
    before = agent._last_reply_at
    stats = agent.drain(MagicMock(), CFG)
    assert stats["sent"] == 0 and stats["failed"] == 1
    # 失败也算一次企微操作：冷却时间戳必须前进（修复前失败不更新，立即重试）
    assert agent._last_reply_at > before
    assert agent._consecutive_send_failures == 1
    assert _status_of(agent.rlog) == "failed"


@pytest.mark.parametrize("detail", [
    "已发送但回读失败：No item with that key",
    "已发送，但库里还没读到（WAL 可能有延迟），请人工看一眼",
])
def test_readback_failure_is_unknown_not_sent(agent, detail):
    agent.core_send.send.return_value = {"ok": True, "conversation_id": "", "detail": detail}
    stats = agent.drain(MagicMock(), CFG)
    assert stats["unknown"] == 1 and stats["sent"] == 0
    assert _status_of(agent.rlog) == "unknown"
    assert agent._consecutive_send_failures == 1
    # unknown 不参与自动补发
    assert agent.rlog.pending(include_failed=True) == []


def test_success_resets_backoff_counter(agent):
    agent.core_send.send.return_value = {"ok": False, "detail": "失败一"}
    agent.drain(MagicMock(), CFG)
    assert agent._consecutive_send_failures == 1
    agent.core_send.send.side_effect = lambda *args, **kwargs: {
        "ok": True, "conversation_id": kwargs["expect_id"], "detail": "sent",
    }
    agent.rlog.record_incoming({
        "id": 11, "conv_id": "S:customer2", "conv_name": "Customer",
        "text": "hi", "type": 2, "time": 200,
    })
    # 第二轮会把上一轮 failed 的第 10 条一起补发（既有行为），两条都成功
    stats = agent.drain(MagicMock(), CFG)
    assert stats["sent"] == 2
    assert agent._consecutive_send_failures == 0
    assert _status_of(agent.rlog) == "sent"


def test_brain_failure_still_blocks_input(agent):
    agent._brain.chat.return_value = {"ok": False, "detail": "HTTP 503"}
    stats = agent.drain(MagicMock(), CFG)
    assert stats["blocked"] == 1
    agent.core_send.send.assert_not_called()


@pytest.mark.parametrize("case,reason", [
    ("ready", None),
    ("hidden", "window_hidden"),
    ("cloaked", "window_unavailable"),
    ("disabled", "window_unavailable"),
    ("picker", "recipient_picker_open"),
    ("picker_during_probe", "recipient_picker_open"),
    ("background_picker", "recipient_picker_open"),
    ("foreign_picker", None),
    ("hidden_picker", None),
    ("foreign", "window_owner_unverified"),
    ("missing", "window_missing"),
    ("locked", "desktop_unavailable"),
    ("probe_error", "window_probe_failed"),
    ("restored", None),
    ("still_minimized", "window_minimized"),
    ("restore_switches_window", "window_changed"),
    ("restore_changes_owner", "window_changed"),
    ("minimized_foreign", "window_owner_unverified"),
])
def test_send_window_guard_checks_current_core_choice(monkeypatch, case, reason):
    agent = load_autopilot(mock_send_window=False)
    monkeypatch.setattr(agent, "log", MagicMock())
    monkeypatch.setattr(agent, "_reply_desktop_active", lambda: case != "locked")
    monkeypatch.setattr(agent, "_foreground_sample", lambda: {"window_class": "weWorkSelectUser"}
                        if case == "picker" or (case == "picker_during_probe" and agent.win.find_window.called)
                        else {"window_class": "Notepad", "foreground_pid": 650})
    monkeypatch.setattr(agent, "_is_wecom_window_owner", lambda pid: pid == 9344 and case not in ("foreign", "minimized_foreign"))
    monkeypatch.setattr(agent.time, "sleep", MagicMock())
    may_restore = case in ("restored", "still_minimized", "restore_switches_window", "restore_changes_owner")
    agent.win.user32.IsIconic.side_effect = lambda _hwnd: (
        case in ("still_minimized", "minimized_foreign") or (may_restore and not agent.win.user32.ShowWindow.called)
    )
    if case == "hidden":
        agent.win.find_window.return_value = {"hwnd": 20, "rect": (0, 0, 1180, 715), "visible": False}
    elif case == "missing":
        agent.win.find_window.return_value = None
    else:
        agent.win.find_window.return_value = {"hwnd": 20, "rect": (0, 0, 1412, 647), "visible": True}
    agent.win.win32gui.IsWindow.return_value = True
    agent.win.win32gui.IsWindowVisible.return_value = case != "hidden"
    agent.win.win32gui.IsWindowEnabled.return_value = case != "disabled"
    agent.win.win32gui.GetClassName.return_value = "WeWorkWindow"
    agent.win.win32process.GetWindowThreadProcessId.return_value = (2, 9344)
    if case in {"background_picker", "foreign_picker", "hidden_picker"}:
        agent.win.win32gui.EnumWindows.side_effect = lambda callback, arg: callback(21, arg)
        agent.win.win32gui.GetClassName.side_effect = lambda hwnd: "WeWorkSelectUser" if hwnd == 21 else "WeWorkWindow"
        agent.win.win32gui.IsWindowVisible.side_effect = lambda hwnd: hwnd == 20 or case != "hidden_picker"
        agent.win.win32process.GetWindowThreadProcessId.side_effect = lambda hwnd: (
            2, 650 if hwnd == 21 and case == "foreign_picker" else 9344
        )
    if case == "restore_switches_window":
        target = agent.win.find_window.return_value
        agent.win.find_window.side_effect = lambda: (
            {**target, "hwnd": 30} if agent.win.user32.ShowWindow.called else target
        )
    if case == "restore_changes_owner":
        agent.win.win32process.GetWindowThreadProcessId.side_effect = lambda _hwnd: (
            (2, 9999) if agent.win.user32.ShowWindow.called else (2, 9344)
        )
    dwm = MagicMock()

    def attribute(_hwnd, _attribute, output, _size):
        output._obj.value = int(case == "cloaked")
        return int(case == "probe_error")

    dwm.DwmGetWindowAttribute.side_effect = attribute
    monkeypatch.setattr(agent.ctypes, "WinDLL", lambda _: dwm, raising=False)
    if may_restore:
        assert agent.desktop_send_ready("health") == (True, "")
        agent.win.user32.ShowWindow.assert_not_called()
    outcome, _, _ = agent._send_text(MagicMock(), "Test", "S:test", "test", route="auto", log_fn=MagicMock())

    if may_restore:
        agent.win.user32.ShowWindow.assert_called_once_with(20, 9)
    else:
        agent.win.user32.ShowWindow.assert_not_called()
    if reason is None:
        agent.core_send.send.assert_called_once()
    else:
        assert outcome == "blocked"
        agent.core_send.send.assert_not_called()
        record = next(call for call in agent.log.call_args_list if call.args == ("wecom_send_window_blocked",))
        assert record.kwargs["reason_code"] == reason


def test_location_card_does_not_start_while_picker_blocks_desktop(monkeypatch):
    agent = load_autopilot()
    agent._guard_recipient = False
    agent._recipient_binding_enabled = False
    agent.desktop_send_ready.return_value = (False, "企微停在选人窗口，待回复已保留")
    send_card = MagicMock(return_value=(True, "sent"))
    monkeypatch.setattr(agent.location_card, "send_card", send_card)
    result = agent._send_location_to_recipient(MagicMock(), "S:own_one", 1, 2, "address", "site")
    assert result == agent.desktop_send_ready.return_value
    send_card.assert_not_called()


def test_process_exit_during_send_leaves_a_durable_unknown(agent):
    def exit_during_send(*args, **kwargs):
        assert _status_of(agent.rlog) == "unknown"
        raise SystemExit(1)

    agent.core_send.send.side_effect = exit_during_send
    with pytest.raises(SystemExit):
        agent.drain(MagicMock(), CFG)
    agent.rlog.init()
    assert agent.rlog.pending(include_failed=True) == []
    agent.drain(MagicMock(), CFG)
    agent.core_send.send.assert_called_once()


@pytest.mark.parametrize("after_enter", [False, True])
def test_wecom_window_replacement_stops_the_old_send(agent, monkeypatch, after_enter):
    old_window, new_window = (20, 901, 100), (30, 902, 200)
    current = old_window
    agent._active_wecom_window = old_window
    agent._active_wecom_account = "own"
    store = MagicMock()
    store.self_id.return_value = "own"
    monkeypatch.setattr(agent, "_wecom_foreground_identity", lambda: current, raising=False)
    tap = agent.win.tap
    hotkey = agent.win.hotkey
    events = MagicMock()
    monkeypatch.setattr(agent, "log", events)

    def sender(*args, log, **kwargs):
        nonlocal current
        log("步骤0 前台就位")
        log("步骤1 已回车进入会话")
        if after_enter:
            log("步骤3 输入框校验通过")
            agent.win.tap("enter")
        current = new_window
        agent.win.hotkey("ctrl", "v")
        return {"ok": False, "detail": "window changed"}

    agent.core_send.send.side_effect = sender
    evidence = {}
    status, _, _ = agent._send_text(store, "Customer", "S:own_customer", "reply",
                                    route="auto", log_fn=MagicMock(), evidence=evidence)
    assert status == ("unknown" if after_enter else "blocked")
    assert evidence.get("unsent", False) is not after_enter
    hotkey.assert_not_called()
    assert tap.call_count == int(after_enter)
    event = next(c.kwargs for c in events.call_args_list if c.kwargs.get("reason_code") == "wecom_window_changed")
    assert (event["expected_wecom_pid"], event["observed_wecom_pid"]) == (901, 902)


def test_wecom_reception_requires_same_account_after_replacement(monkeypatch, tmp_path):
    agent = load_autopilot()
    original, replacement = (20, 901, 100), (30, 902, 200)
    selected = original
    store = MagicMock()
    store.self_id.return_value = "own"
    monkeypatch.setattr(agent, "_wecom_selected_identity", lambda: selected, raising=False)
    store.data_dir = tmp_path / "Documents" / "WXWork" / "own" / "Data"
    other_dir = store.data_dir.parents[1] / "other" / "Data"
    for directory in (store.data_dir, other_dir):
        directory.mkdir(parents=True)
        (directory / "message.db").touch()
    monkeypatch.setenv("USERPROFILE", str(tmp_path))
    owners = {store.data_dir / "message.db": {original[1]}, other_dir / "message.db": {replacement[1]}}
    monkeypatch.setattr(agent, "_wecom_database_owners", owners.get)
    refreshed = MagicMock()
    monkeypatch.setattr(agent, "refresh_store", refreshed)

    assert agent._prepare_wecom_reception(store, "online")
    assert not agent._prepare_wecom_reception(store, "login_required")
    selected = replacement
    store.self_id.return_value = "other"
    assert not agent._prepare_wecom_reception(store, "online")
    assert agent._active_wecom_window is None
    owners[other_dir / "message.db"] = set()
    owners[store.data_dir / "message.db"] = {replacement[1]}
    assert not agent._prepare_wecom_reception(store, "online")
    store.self_id.return_value = "own"
    assert agent._prepare_wecom_reception(store, "online")
    assert agent._active_wecom_window == replacement
    assert refreshed.call_count == 2


def test_unsent_replacement_preserves_pending_reply(agent, monkeypatch):
    store = MagicMock()
    store.self_id.return_value = "own"
    agent._active_wecom_window = (20, 901, 100)
    agent._active_wecom_account = "own"
    with sqlite3.connect(agent.rlog.DB_PATH) as db:
        db.execute("UPDATE reply_log SET conv_id='S:own_customer' WHERE message_id='10'")
    monkeypatch.setattr(agent, "_wecom_foreground_identity", lambda: (30, 902, 200))

    def sender(*args, log, **kwargs):
        log("步骤0 前台就位")
        agent.win.hotkey("ctrl", "f")
        return {"ok": False}

    agent.core_send.send.side_effect = sender
    stats = agent.drain(store, CFG)
    row = next(row for row in agent.rlog.recent(5) if row["message_id"] == "10")
    assert (row["status"], row["attempts"], stats["blocked"]) == ("pending", 0, 1)
    agent.win.hotkey.assert_not_called()


def test_recovery_priority_applies_before_pending_batch_limit(agent):
    agent.rlog.record_incoming({"id": 11, "conv_id": "S:own_new", "conv_name": "New Customer",
                                "text": "new question", "type": 2, "time": 200})
    assert [row["message_id"] for row in agent.rlog.pending(limit=1)] == ["10"]
    assert [row["message_id"] for row in agent.rlog.pending(limit=1, prefer_since=150)] == ["11"]


def test_window_switch_between_chord_keys_vetoes_second_key(agent, monkeypatch):
    current = (20, 901, 100)
    monkeypatch.setattr(agent, "_wecom_foreground_identity", lambda: current)
    physical_key = agent.win._key

    def ctrl_v(*_):
        nonlocal current
        agent.win._key(17)
        current = (30, 902, 200)
        agent.win._key(86)

    agent.win.hotkey.side_effect = ctrl_v
    with pytest.raises(agent._WecomWindowChanged):
        with agent._check_recipient_at_enter(False, lambda: True,
                before_input=lambda: agent._require_wecom_input_window((20, 901, 100))):
            agent.win.hotkey("ctrl", "v")
    physical_key.assert_called_once_with(17, up=False)


def test_rebound_account_cannot_send_a_previous_accounts_private_reply(agent):
    agent._active_wecom_account = "own"
    store = MagicMock()
    store.self_id.return_value = "own"
    status, _, _ = agent._send_text(store, "Customer", "S:old_customer", "reply",
                                    route="auto", log_fn=MagicMock())
    assert status == "blocked"
    agent.core_send.send.assert_not_called()


@pytest.mark.parametrize("outgoing", [[], ["hi"], ["hi", "hi"], ["different"]])
def test_recovery_confirms_only_a_unique_outbound(agent, tmp_path, outgoing):
    account, cid, mid = "own", "S:own_customer", "11"
    agent.rlog.record_incoming({"id": mid, "conv_id": cid, "conv_name": "Customer",
                                "text": "salary?", "type": 2, "time": 100})
    assert agent.rlog.begin_reply_attempt(mid, cid, "Agent", "hi")
    agent.rlog.mark_unknown(mid, cid, "window changed", "Agent", "hi",
                            wecom_enter_at=110.1, wecom_before_ids=["20"])
    path = tmp_path / "outgoing.db"
    with sqlite3.connect(path) as conn:
        conn.execute("CREATE TABLE message_table (message_id INTEGER, conversation_id TEXT, sender_id TEXT,"
                     " send_time INTEGER, content_type INTEGER, content TEXT)")
        conn.execute("INSERT INTO message_table VALUES (20,?,'own',110,2,'hi')", (cid,))
        conn.executemany("INSERT INTO message_table VALUES (?,?,'own',111,2,?)",
                         [(index, cid, body) for index, body in enumerate(outgoing, 21)])
    store = MagicMock()
    store.self_id.return_value = account
    store._conn.side_effect = lambda _: sqlite3.connect(path)
    agent._reconcile_wecom_sends(store, account)
    row = next(row for row in agent.rlog.recent(5) if row["message_id"] == mid)
    assert row["last_step"] == ("sent-confirmed" if outgoing == ["hi"] else "unknown")
    assert all(pending["message_id"] != mid for pending in agent.rlog.pending())

def test_send_events_link_foreground_samples_without_message_content(agent, monkeypatch, tmp_path):
    monkeypatch.setattr(agent, "LOG_DIR", tmp_path)
    monkeypatch.setattr(agent, "LOG_PATH", tmp_path / "run.log")
    monkeypatch.setattr(agent, "_foreground_sample", lambda: {"foreground_pid": 42, "window_class": "ConsoleWindowClass"})

    def send(*args, log, **kwargs):
        log("开始发送 -> 「测试昵称」：hidden-test-body")
        log("步骤0 前台就位、窗口可见")
        log("步骤3 输入框校验通过（hidden-test-hint）")
        log("步骤4 已回车发送")
        return {"ok": True, "conversation_id": "", "detail": "库里还没读到"}

    agent.core_send.send.side_effect = send
    agent.drain(MagicMock(), CFG)
    lines = (tmp_path / "run.log").read_text(encoding="utf-8")
    events = [line for line in lines.splitlines() if " wecom_send " in line]
    fields = [dict(field.split("=", 1) for field in line.split(" wecom_send ", 1)[1].split()) for line in events]
    assert [event["phase"] for event in fields] == ["start", "core_0", "core_3", "core_4", "result"]
    assert len({event["attempt_id"] for event in fields}) == 1
    assert all(event["route"] == "auto" and event["foreground_pid"] == "42" for event in fields)
    assert all(event["trace_id"] and event["part"] == "1" for event in fields)
    assert fields[-1]["outcome"] == "unknown"
    assert fields[-1]["reason_code"] == "target_conversation_missing"
    assert "hidden-test-body" not in lines and "hidden-test-hint" not in lines


def test_approved_recovery_requeues_only_selected_unknown_record(tmp_path):
    spec = importlib.util.spec_from_file_location(
        "isolated_reply_store2",
        agent_loader.AGENT_DIR / "reply_store.py",
    )
    records = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(records)
    records.DB_PATH = tmp_path / "reply_log.db"
    records.init()
    records.record_incoming({
        "id": 10, "conv_id": "S:customer", "conv_name": "Customer",
        "text": "salary?", "type": 2, "time": 100,
    })
    records.mark_unknown("10", "S:customer", "已发送但回读失败", scene="kb", reply_text="hi")
    assert records.pending(include_failed=True) == []
    assert records.queue_reply_recovery("S:customer", "10", reason="checked", operator="test") == "queued"
    rows = records.pending(include_failed=True)
    assert len(rows) == 1 and rows[0]["status"] == "pending"


def _rich_plain_text(*parts):
    def sized(tag, payload):
        length = len(payload)
        prefix = bytes((length,)) if length < 128 else bytes((0x80 | (length & 127), length >> 7))
        return tag + prefix + payload

    return b"".join(
        sized(b"\x0a", b"\x08\x00" + sized(b"\x12", sized(b"\x0a", part.encode("utf-8"))))
        for part in parts
    )


@pytest.mark.parametrize(("case", "status"), [
    ("exact", "sent"),
    ("previous_id", "unknown"),
    ("wrong_body", "unknown"),
    ("duplicate", "unknown"),
    ("other_new_outbound", "unknown"),
    ("foreign_core_cid", "unknown"),
    ("no_final_enter", "unknown"),
    ("invalid_fragment", "unknown"),
])
def test_guarded_opening_confirms_exact_fragmented_outbound(monkeypatch, case, status):
    agent = load_autopilot()
    cid = "S:self_one"
    first = "Long first line " * 10
    body = first + "\U0001f600" + "\nsecond line"
    exact = _rich_plain_text(first, "\U0001f600", "\nsecond line")
    agent._guard_recipient = True
    store = MagicMock()
    store.self_id.return_value = "self"
    store.contacts.return_value = {"one": "Dark"}
    c = store._conn.return_value
    rows = [(42, exact)]
    if case == "wrong_body":
        rows = [(42, _rich_plain_text(first, "\nsecond line"))]
    if case == "invalid_fragment":
        rows = [(42, exact[:-1])]
    if case == "duplicate":
        rows.append((43, exact))
    if case == "other_new_outbound":
        rows.append((43, "Another message"))
    c.execute.return_value.fetchall.side_effect = [
        rows if case == "previous_id" else [],
        rows,
    ]
    heading = (1, b"heading")
    monkeypatch.setattr(agent, "_recipient_heading", lambda: heading)
    monkeypatch.setattr(agent, "_recognize_recipient_heading", lambda *_: "Dark")

    def send(_store, _name, _body, *, log, **_):
        log("\u6b65\u9aa40 foreground")
        agent.win.tap("enter")
        log("\u6b65\u9aa41 selected")
        log("\u6b65\u9aa43 checked")
        if case != "no_final_enter":
            agent.win.tap("enter")
            log("\u6b65\u9aa44 sent")
        return {"ok": True, "conversation_id": "S:self_other" if case == "foreign_core_cid" else ""}

    agent.core_send.send.side_effect = send
    actual, _, outbound_id = agent._send_text(store, "Dark", cid, body, route="opening", log_fn=MagicMock())
    assert actual == status
    assert outbound_id == (cid + ":42" if status == "sent" else "")
    agent.core_send.send.assert_called_once()
