"""控制台主动发消息：客户端 claim 指令 → 键鼠发送 → 回执。

agent/autopilot.py 在真实机器上依赖 pywin32 / 键鼠补丁；这里沿用
test_bridge_heartbeat 的做法，用桩替代 wecom_io_core / compat，
被测的 claim / 发送编排 / 回执本身只调 HTTP 和 core_send，桩不影响逻辑。
"""

from __future__ import annotations

import json
from hashlib import sha256
import types
from unittest.mock import MagicMock

import pytest

from tests.agent_loader import load_autopilot as _load_autopilot
from tests.agent_loader import load_reply_store


@pytest.fixture(autouse=True)
def _real_command_journal(tmp_path, monkeypatch):
    original = _load_autopilot

    def load():
        module = original()
        module.rlog = load_reply_store(tmp_path / "reply_log.db")
        return module

    monkeypatch.setattr(f"{__name__}._load_autopilot", load)


def _reset(autopilot):
    """CLAIM_INTERVAL / 冷却都是模块级状态，测试之间必须重置。"""
    autopilot._last_claim_at = 0.0
    autopilot._last_reply_at = 0.0
    autopilot._last_error = ""


class FakeBridge:
    """桥接客户端桩：只记录 claim / receipt 调用。"""

    enabled = True
    base_url = "http://bridge.example"
    device_code = "pc-office-01"

    def __init__(self, command: dict | None = None, claim_exc: Exception | None = None):
        self.command = command
        self.claim_exc = claim_exc
        self.claim_filters: list[str] = []
        self.receipts: list[tuple] = []
        # error 单独记：历史断言按 4 元组精确比较，不能改 receipts 的形状
        self.receipt_errors: list[str] = []
        self.bindings: list[tuple] = []

    @property
    def claim_calls(self):
        return len(self.claim_filters)

    def claim(self, only: str = ""):
        self.claim_filters.append(only)
        if self.claim_exc is not None:
            raise self.claim_exc
        if only and (self.command or {}).get("kind", "message") != only:
            return None
        return self.command

    def receipt(self, command_id, lease_token, status, message_id="", error=""):
        self.receipts.append((command_id, lease_token, status, message_id))
        self.receipt_errors.append(error)
        return {"ok": True}

    def report_recipient_binding(self, account_id, conversation_id, status, remark=""):
        self.bindings.append((account_id, conversation_id, status, remark))
        return {"ok": True}


ACCOUNT_ID = "1688858186855249"
COMMAND = {
    "id": "cmd-0001",
    "device_code": "pc-office-01",
    "customer_id": 700004,
    "contact_id": f"S:{ACCOUNT_ID}_7881299918302353",
    "nickname": "青冥",
    "content": "你好，这边是人工客服",
    "status": "claimed",
    "lease_token": "lease-abc",
    "lease_until": 4102444800000,
}


def _mock_store(name: str = "青冥"):
    """真实 Store 的替身：会话列表里有一个可发送的客户会话。"""
    store = MagicMock()
    store.self_id.return_value = ACCOUNT_ID
    store.sessions.return_value = [{"name": name, "id": COMMAND["contact_id"]}]
    return store


def _cfg(**over):
    cfg = {"cooldown": 0.0, "dry_run": False}
    cfg.update(over)
    return cfg


@pytest.mark.parametrize("result", ["sent", "blocked", "wrong-account", "wrong-chat"])
def test_registration_text_recovery_requires_bound_account_and_private_receipt(monkeypatch, result):
    agent = _load_autopilot()
    cid = COMMAND["contact_id"]
    prompt = "麻烦发一下你的姓名和手机号，我帮你登记面试。"
    command = {**COMMAND, "kind": "manual_attachment", "content": prompt,
               "attachment": {"kind": "text", "account_id": ACCOUNT_ID}}
    bridge = FakeBridge(command)
    monkeypatch.setattr(agent.rlog, "queue_contact_state", lambda _: "held")
    monkeypatch.setattr(agent, "_opening_account_matches", lambda _, account: account == ACCOUNT_ID and result != "wrong-account")

    def guarded_text(store, name, target, body, **options):
        assert target == cid and body == prompt and options["require_recipient"]
        assert options["authorize_before_paste"]() and options["dispatch_guard"]()
        if result == "blocked":
            return "blocked", "会话核验未通过", ""
        return "sent", "", ("S:another" if result == "wrong-chat" else cid) + ":321"

    sender = MagicMock(side_effect=guarded_text)
    monkeypatch.setattr(agent, "_send_text", sender)
    agent.pump_commands(_mock_store(), _cfg(), bridge=bridge)
    assert sender.call_count == int(result != "wrong-account")
    if result == "sent":
        assert bridge.receipts[-1][2:] == ("succeeded", cid + ":321")
    else:
        assert bridge.receipts[-1][2] in ("failed", "unknown")


@pytest.mark.parametrize("recipient_ok", [True, False])
def test_manual_location_opens_verified_conversation_and_receipts_only_native_card(monkeypatch, recipient_ok):
    autopilot = _load_autopilot()
    point = {"name": "内环东路", "address": "广州大学城", "lat": 23.055726, "lng": 113.391448}
    command = {**COMMAND, "kind": "manual_attachment", "attachment": {"kind": "location", "location": point, "account_id": ACCOUNT_ID}}
    store = _mock_store()
    bridge = FakeBridge(command)
    cid = COMMAND["contact_id"]
    monkeypatch.setattr(autopilot, "_opening_account_matches", lambda *_: True)
    monkeypatch.setattr(autopilot, "_recipient_unchanged", lambda *_: True)
    monkeypatch.setattr(autopilot, "_location_outbound", lambda *_: {})

    def navigate(*args, **kwargs):
        assert args[3] == "" and kwargs["open_only"] and kwargs["prepare_draft"]
        assert kwargs["route"] == "manual_attachment"
        assert kwargs["retry_missing_heading"]
        autopilot._recipient_proof = (cid if recipient_ok else "S:wrong", object())
        return "ready", "", ""

    send_card = MagicMock(return_value=("sent", "", f"{cid}:321"))
    monkeypatch.setattr(autopilot, "_send_text", navigate)
    monkeypatch.setattr(autopilot, "_send_opening_card", send_card)
    autopilot.pump_commands(store, _cfg(), bridge=bridge)
    assert bridge.receipts[-1][2:] == (("succeeded", f"{cid}:321") if recipient_ok else ("failed", ""))
    assert send_card.call_count == int(recipient_ok)
    if recipient_ok:
        assert send_card.call_args.args[2] == point


def test_manual_image_loads_versioned_server_file_before_opening_chat(monkeypatch, tmp_path):
    autopilot = _load_autopilot()
    file = tmp_path / "image.png"
    file.write_bytes(b"png fixture")
    alias = f"dify-asset-21-{sha256(file.read_bytes()).hexdigest()}.png"
    command = {**COMMAND, "kind": "manual_attachment", "attachment": {"kind": "image", "media": alias, "account_id": ACCOUNT_ID}}
    bridge = FakeBridge(command)
    bridge.token = "test-token"
    store = _mock_store()
    cid = COMMAND["contact_id"]
    monkeypatch.setattr(autopilot, "_opening_account_matches", lambda *_: True)
    monkeypatch.setattr(autopilot, "_recipient_unchanged", lambda *_: True)
    download = MagicMock(return_value=(True, ""))
    monkeypatch.setattr(autopilot.media_fetch, "ensure_media", download)
    monkeypatch.setattr(autopilot.media_fetch, "local_file", lambda _: file)

    def navigate(*args, **kwargs):
        download.assert_called_once()
        assert kwargs["prepare_draft"]
        assert not kwargs["retry_missing_heading"]
        autopilot._recipient_proof = (cid, object())
        return "ready", "", ""

    send_media = MagicMock(return_value=("sent", "", f"{cid}:321"))
    monkeypatch.setattr(autopilot, "_send_text", navigate)
    monkeypatch.setattr(autopilot, "_send_agent_media_readback", send_media)
    autopilot.pump_commands(store, _cfg(), bridge=bridge)
    assert download.call_args.args == (alias, "图片")
    assert download.call_args.kwargs["base_url"] == bridge.base_url
    assert send_media.call_args.args[1:4] == (cid, alias, "manual_image")
    assert bridge.receipts[-1][2:] == ("succeeded", f"{cid}:321")


@pytest.mark.parametrize("new_ids,confirmed,status,expected", [
    ([102], True, "succeeded", "S:1688858186855249_7881299918302353:102"),
    ([102, 103], True, "unknown", ""),
    ([], True, "unknown", ""),
    ([102], False, "succeeded", "S:1688858186855249_7881299918302353:102"),
])
def test_manual_receipt_correlates_only_one_new_confirmed_database_message(new_ids, confirmed, status, expected):
    autopilot = _load_autopilot()
    store = _mock_store()
    old = (101, COMMAND["content"])
    query = store._conn.return_value.execute
    query.return_value.fetchall.side_effect = [[old], [old, *((mid, COMMAND["content"]) for mid in new_ids)]]
    autopilot.core_send.send.return_value = {
        "ok": True, "conversation_id": COMMAND["contact_id"] if confirmed else "", "detail": "ok",
    }
    bridge = FakeBridge(command=dict(COMMAND))
    assert autopilot.pump_commands(store, _cfg(), bridge=bridge) == {
        "claimed": 1, "sent": int(status == "succeeded"), "failed": int(status == "unknown"),
    }
    assert bridge.receipts[-1][2:] == (status, expected)
    assert all(call.args[1] == (COMMAND["contact_id"], ACCOUNT_ID) for call in query.call_args_list)
    store.refresh.assert_not_called()


# --------------------------------------------------------------------------- #
# 1. 领到指令 → 用会话昵称和内容调用键鼠发送 → 回执 succeeded
# --------------------------------------------------------------------------- #
def test_claim_sends_with_keyboard_and_reports_success(monkeypatch, capsys):
    autopilot = _load_autopilot()
    _reset(autopilot)
    sent: list[tuple] = []

    def fake_send(store, name, text, **kwargs):
        sent.append((name, text, kwargs.get("verify_db"), kwargs.get("expect_id")))
        return {"ok": True, "conversation_id": COMMAND["contact_id"], "detail": "已发送"}

    monkeypatch.setattr(autopilot, "core_send", types.SimpleNamespace(send=fake_send))
    bridge = FakeBridge(command=dict(COMMAND))
    store = _mock_store()
    store._conn.return_value.execute.return_value.fetchall.side_effect = [[], [(102, COMMAND["content"])]]

    stats = autopilot.pump_commands(store, _cfg(cooldown=0.0), bridge=bridge, wecom_state="online")

    assert stats == {"claimed": 1, "sent": 1, "failed": 0}
    # 用昵称做搜索关键词，人工回读开启并约束目标 contact_id。
    assert sent == [("青冥", "你好，这边是人工客服", True, "S:1688858186855249_7881299918302353")]
    assert bridge.receipts == [("cmd-0001", "lease-abc", "succeeded", f"{COMMAND['contact_id']}:102")]
    assert autopilot._last_reply_at > 0  # 发送后进入冷却，自动回复不会立刻抢键鼠
    out = capsys.readouterr().out
    assert "[指令] 人工发送" in out and "已发送" in out


# --------------------------------------------------------------------------- #
# 2. 发送失败 → 落 failed 回执，指令不会卡在 claimed
# --------------------------------------------------------------------------- #
def test_window_blocked_after_manual_text_keeps_partial_delivery_for_review(monkeypatch):
    autopilot = _load_autopilot()
    _reset(autopilot)
    autopilot.desktop_send_ready.side_effect = [(True, ""), (True, ""), (False, "窗口不可用")]
    autopilot.core_send.split_media_marks = MagicMock(return_value=(COMMAND["content"], [("image", "asset.png")]))
    autopilot.core_send.send.return_value = {"ok": True, "conversation_id": COMMAND["contact_id"]}
    bridge = FakeBridge(command=dict(COMMAND))
    store = _mock_store()
    store._conn.return_value.execute.return_value.fetchall.side_effect = [[], [(102, COMMAND["content"])]]

    assert autopilot.pump_commands(store, _cfg(), bridge=bridge, wecom_state="online")["failed"] == 1

    autopilot.core_send.send.assert_called_once()
    autopilot.core_send.paste_media.assert_not_called()
    assert bridge.receipts == [("cmd-0001", "lease-abc", "unknown", f"{COMMAND['contact_id']}:102")]


def test_send_failure_reports_failed_receipt(monkeypatch):
    autopilot = _load_autopilot()
    _reset(autopilot)
    monkeypatch.setattr(
        autopilot,
        "core_send",
        types.SimpleNamespace(send=lambda store, name, text, **kw: {"ok": False, "detail": "没找到企业微信窗口"}),
    )
    bridge = FakeBridge(command=dict(COMMAND))

    stats = autopilot.pump_commands(_mock_store(), _cfg(), bridge=bridge, wecom_state="online")

    assert stats == {"claimed": 1, "sent": 0, "failed": 1}
    assert bridge.receipts == [("cmd-0001", "lease-abc", "failed", "")]
    assert autopilot._last_error == "没找到企业微信窗口"


# --------------------------------------------------------------------------- #
# 3. 发送抛异常 → 回执 failed，异常不外抛
# --------------------------------------------------------------------------- #
def test_send_exception_is_contained(monkeypatch):
    autopilot = _load_autopilot()
    _reset(autopilot)

    def boom(*args, **kwargs):
        raise OSError("clipboard died")

    monkeypatch.setattr(autopilot, "core_send", types.SimpleNamespace(send=boom))
    bridge = FakeBridge(command=dict(COMMAND))

    stats = autopilot.pump_commands(_mock_store(), _cfg(), bridge=bridge, wecom_state="online")

    assert stats == {"claimed": 1, "sent": 0, "failed": 1}
    assert bridge.receipts[-1][2] == "unknown"


# --------------------------------------------------------------------------- #
# 4. 企微非 online 只查刷新指令；已登录但发送未就绪时只领设置备注
# --------------------------------------------------------------------------- #
@pytest.mark.parametrize("wecom_state", ["hidden", "scanning"])
def test_unavailable_wecom_claims_only_qr_refresh_commands(wecom_state):
    """未登录 / 扫码中：设置备注要操作窗口，没登录做不了，只领刷新指令。"""
    autopilot = _load_autopilot()
    _reset(autopilot)
    autopilot.desktop_send_ready.return_value = (False, "企微窗口不可用")
    bridge = FakeBridge(command=dict(COMMAND))

    assert autopilot.pump_commands(MagicMock(), _cfg(), bridge=bridge, wecom_state=wecom_state) == {
        "claimed": 0, "sent": 0, "failed": 0,
    }
    assert bridge.claim_filters == ["refresh_login_qr"]
    assert bridge.receipts == []
    autopilot.core_send.send.assert_not_called()


def test_logged_in_but_desktop_unavailable_claims_only_remark():
    """已登录、只是发送未就绪：改备注只是点通讯录，仍然做得成，所以只领 set_remark。

    2026-11-26 之前这里领的是 refresh_login_qr，导致窗口一黑备注就永久卡在
    队列里，网页上点了没反应。
    """
    autopilot = _load_autopilot()
    _reset(autopilot)
    autopilot.desktop_send_ready.return_value = (False, "企微窗口不可用")
    bridge = FakeBridge(command=dict(COMMAND, kind="set_remark"))

    autopilot.pump_commands(MagicMock(), _cfg(), bridge=bridge, wecom_state="online")

    assert bridge.claim_filters == ["set_remark"]
    autopilot.core_send.send.assert_not_called()


def test_dry_run_and_missing_bridge_never_claim():
    autopilot = _load_autopilot()
    _reset(autopilot)
    autopilot.desktop_send_ready.return_value = (False, "企微窗口不可用")
    bridge = FakeBridge(command=dict(COMMAND))

    assert autopilot.pump_commands(_mock_store(), _cfg(dry_run=True), bridge=bridge, wecom_state="online") == {
        "claimed": 0, "sent": 0, "failed": 0,
    }
    assert bridge.claim_filters == []
    assert autopilot.pump_commands(_mock_store(), _cfg(), bridge=None, wecom_state="online")["claimed"] == 0


# --------------------------------------------------------------------------- #
# 5. claim 请求异常 → 只记日志，主循环不受影响
# --------------------------------------------------------------------------- #
def test_claim_exception_does_not_raise(capsys):
    autopilot = _load_autopilot()
    _reset(autopilot)
    bridge = FakeBridge(claim_exc=TimeoutError("timed out"))

    stats = autopilot.pump_commands(_mock_store(), _cfg(), bridge=bridge, wecom_state="online")

    assert stats == {"claimed": 0, "sent": 0, "failed": 0}
    assert "[指令] 领取失败（忽略）" in capsys.readouterr().out


def test_missing_nickname_fails_fast_without_touching_keyboard(monkeypatch):
    autopilot = _load_autopilot()
    _reset(autopilot)
    called = []
    monkeypatch.setattr(autopilot, "core_send", types.SimpleNamespace(send=lambda *a, **kw: called.append(1) or {"ok": True}))
    bridge = FakeBridge(command={**COMMAND, "nickname": ""})

    stats = autopilot.pump_commands(_mock_store(), _cfg(), bridge=bridge, wecom_state="online")

    assert stats == {"claimed": 1, "sent": 0, "failed": 1}
    assert called == []
    assert bridge.receipts == [("cmd-0001", "lease-abc", "failed", "")]


# --------------------------------------------------------------------------- #
# 6. 10 秒节流：同一个周期内重复调用不会再领
# --------------------------------------------------------------------------- #
def test_claim_is_throttled(monkeypatch):
    autopilot = _load_autopilot()
    _reset(autopilot)
    monkeypatch.setattr(autopilot, "core_send", types.SimpleNamespace(send=lambda *a, **kw: {"ok": True, "detail": "ok"}))
    bridge = FakeBridge(command=dict(COMMAND))

    autopilot.pump_commands(_mock_store(), _cfg(), bridge=bridge, wecom_state="online")
    autopilot.pump_commands(_mock_store(), _cfg(), bridge=bridge, wecom_state="online")

    assert bridge.claim_calls == 1


# --------------------------------------------------------------------------- #
# 6b. 盲发护栏：跨账号、系统会话或找不到联系人的指令不触发发送
# --------------------------------------------------------------------------- #
def test_refuses_conversation_from_another_login(capsys):
    autopilot = _load_autopilot()
    store = _mock_store()
    store.self_id.return_value = "1688858186855299"
    bridge = FakeBridge(command=dict(COMMAND))

    assert autopilot.pump_commands(store, _cfg(), bridge=bridge, wecom_state="online") == {
        "claimed": 1, "sent": 0, "failed": 1,
    }
    autopilot.core_send.send.assert_not_called()
    autopilot.core_send.paste_media.assert_not_called()
    assert bridge.receipts == [("cmd-0001", "lease-abc", "failed", "")]
    assert "目标会话属于账号" in capsys.readouterr().out


def test_refuses_system_conversation(monkeypatch, capsys):
    autopilot = _load_autopilot()
    _reset(autopilot)
    called: list = []
    monkeypatch.setattr(autopilot, "core_send", types.SimpleNamespace(send=lambda *a, **kw: called.append(1) or {"ok": True}))
    bridge = FakeBridge(command={**COMMAND, "nickname": "我的客服"})
    store = _mock_store("我的客服")

    stats = autopilot.pump_commands(store, _cfg(), bridge=bridge, wecom_state="online")

    assert stats == {"claimed": 1, "sent": 0, "failed": 1}
    assert called == []
    assert bridge.receipts == [("cmd-0001", "lease-abc", "failed", "")]
    assert "系统/官方会话" in capsys.readouterr().out


def test_refuses_name_missing_from_wecom_sessions(monkeypatch, capsys):
    autopilot = _load_autopilot()
    _reset(autopilot)
    called: list = []
    monkeypatch.setattr(autopilot, "core_send", types.SimpleNamespace(send=lambda *a, **kw: called.append(1) or {"ok": True}))
    bridge = FakeBridge(command={**COMMAND, "nickname": "查无此人"})
    store = _mock_store()

    stats = autopilot.pump_commands(store, _cfg(), bridge=bridge, wecom_state="online")

    assert stats == {"claimed": 1, "sent": 0, "failed": 1}
    assert called == []
    assert bridge.receipts == [("cmd-0001", "lease-abc", "failed", "")]
    assert "不在企微会话列表" in capsys.readouterr().out


# --------------------------------------------------------------------------- #
# 7. BridgeClient 的方法/路径/头/体
# --------------------------------------------------------------------------- #
def test_bridge_client_claim_and_receipt_request_shape(monkeypatch):
    autopilot = _load_autopilot()
    agent_client = autopilot.agent_client
    captured: list = []

    class FakeResp:
        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def read(self):
            return json.dumps({"command": {"id": "cmd-1"}}).encode()

    class FakeOpener:
        def open(self, req, timeout=None):
            captured.append(req)
            return FakeResp()

    monkeypatch.setattr(agent_client.urllib.request, "build_opener", lambda *a, **kw: FakeOpener())
    bridge = agent_client.BridgeClient("http://119.91.113.100:4222", "bridge-tok", "pc-office-01")

    assert bridge.claim() == {"id": "cmd-1"}
    assert bridge.claim(only="refresh_login_qr") == {"id": "cmd-1"}
    bridge.receipt("cmd-1", "lease-1", "succeeded", "keyboard-cmd-1")

    claim_req, refresh_claim_req, receipt_req = captured
    assert claim_req.get_method() == "POST"
    assert claim_req.full_url == "http://119.91.113.100:4222/api/v1/bridge/devices/pc-office-01/claim"
    assert claim_req.get_header("Authorization") == "Bearer bridge-tok"
    assert json.loads(claim_req.data) == {}
    assert refresh_claim_req.get_method() == "POST"
    assert refresh_claim_req.full_url == f"{claim_req.full_url}?only=refresh_login_qr"

    assert receipt_req.full_url == "http://119.91.113.100:4222/api/v1/bridge/devices/pc-office-01/receipts"
    assert json.loads(receipt_req.data) == {
        "command_id": "cmd-1",
        "lease_token": "lease-1",
        "status": "succeeded",
        "message_id": "keyboard-cmd-1",
        "error": "",
    }

def test_successful_remark_reports_verified_immediately(monkeypatch):
    """备注写完立刻上报核验结果，别等客户下一条消息。

    原来只有 inbound 时才核验并上报，运营点完「自动设备注」界面会一直停在
    「等待企微核验」，看不出到底成没成。
    """
    autopilot = _load_autopilot()
    _reset(autopilot)
    autopilot._recipient_reports.clear()
    autopilot.desktop_send_ready.return_value = (False, "企微窗口不可用")
    payload = {
        "conversation_id": COMMAND["contact_id"],
        "user_id": "7881299918302353",
        "name": "青冥",
        "remark": "CRabc123",
    }
    monkeypatch.setattr(autopilot.remark_ui, "set_remark", lambda *a, **kw: (True, "已设置备注 CRabc123"))
    bridge = FakeBridge(command=dict(COMMAND, kind="set_remark", content=json.dumps(payload)))

    autopilot.pump_commands(_mock_store(), _cfg(), bridge=bridge, wecom_state="online")
    autopilot._publish_recipient_reports(bridge)

    assert bridge.bindings == [(ACCOUNT_ID, COMMAND["contact_id"], "verified", "CRabc123")]


def test_failed_remark_does_not_report_verified(monkeypatch):
    """没写成功就不能报 verified，否则前端会把失败的备注当成已核验。"""
    autopilot = _load_autopilot()
    _reset(autopilot)
    autopilot._recipient_reports.clear()
    autopilot.desktop_send_ready.return_value = (False, "企微窗口不可用")
    payload = {"conversation_id": COMMAND["contact_id"], "user_id": "7881299918302353",
               "name": "青冥", "remark": "CRabc123"}
    monkeypatch.setattr(autopilot.remark_ui, "set_remark",
                        lambda *a, **kw: (False, "已操作界面但库里备注仍是「空」"))
    bridge = FakeBridge(command=dict(COMMAND, kind="set_remark", content=json.dumps(payload)))

    autopilot.pump_commands(_mock_store(), _cfg(), bridge=bridge, wecom_state="online")
    autopilot._publish_recipient_reports(bridge)

    assert bridge.bindings == []
    assert bridge.receipts[-1][2] == "failed"
    assert bridge.receipt_errors[-1] == "已操作界面但库里备注仍是「空」"
