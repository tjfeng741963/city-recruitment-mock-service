from unittest.mock import MagicMock
from hashlib import sha256
import json

import pytest

from tests.agent_loader import load_autopilot, load_reply_store


CID = "S:self_candidate"
INBOUND = 1_800_000_000_000
LOCATION = "面试点：广州\nhttps://uri.amap.com/marker?position=113.4,23.1"


@pytest.fixture
def setup(tmp_path, monkeypatch):
    agent = load_autopilot()
    agent.original_send_text = agent._send_text
    agent.rlog = load_reply_store(tmp_path / "reply_log.db")
    store = MagicMock()
    store.self_id.return_value = "self"
    store.contacts.return_value = {"candidate": "嘉宝"}
    store.data_dir = tmp_path
    monkeypatch.setattr(agent, "find_data_dir", MagicMock(return_value=tmp_path))
    monkeypatch.setattr(agent, "_recontact_scan_inbound", MagicMock(return_value=True))
    command = {
        "kind": "recontact", "id": "recontact-1", "lease_token": "lease-1",
        "lease_until": 4_102_444_800_000, "contact_id": CID, "nickname": "嘉宝",
        "content": LOCATION, "recontact_kind": "location", "recontact_account_id": "self",
        "recontact_inbound_before_ms": INBOUND,
    }
    bridge = agent.agent_client.BridgeClient("https://bridge.example", "test-token", "dev-01")

    def request(method, path, body):
        assert method == "POST"
        if "/claim?recontact=1&appointment=2&interview_followup=1" in path:
            return {"command": command}
        if path.endswith("/recontact-check"):
            assert body == {"command_id": command["id"], "lease_token": command["lease_token"]}
            return {"ok": True}
        if path.endswith("/receipts"):
            return {"ok": True}
        pytest.fail(f"Unexpected bridge operation {path}")

    monkeypatch.setattr(bridge, "_request", MagicMock(side_effect=request))
    monkeypatch.setattr(agent, "_recontact_latest_inbound", MagicMock(return_value=(INBOUND,"1")))
    monkeypatch.setattr(agent, "_send_text", MagicMock(return_value=("sent", "已回读", CID + ":11")))
    monkeypatch.setattr(agent.compat, "wait_clipboard_writable", MagicMock(return_value=True))
    monkeypatch.setattr(agent.core_send, "paste_media", MagicMock(return_value=(True, "已回读")))
    return agent, store, bridge, command


def assert_receipt(bridge, status, message_id="", reason=""):
    receipts = [call.args[2] for call in bridge._request.call_args_list if call.args[1].endswith("/receipts")]
    assert len(receipts) == 1
    result = receipts[0]
    assert (result["status"], result["message_id"]) == (status, message_id)
    assert reason in result["error"]


@pytest.mark.parametrize("evidence", ["current", "newer", "missing", "other-account"])
def test_blank_recontact_requires_device_bound_latest_inbound(setup, evidence):
    agent, store, bridge, command = setup
    command.update(nickname="   ", recontact_kind="text", content="面试能到场吗？")
    if evidence != "missing":
        identity = json.dumps([bridge.device_code, CID + ":1"], separators=(",", ":"))
        command["recontact_inbound_source"] = "bridge-inbound:" + sha256(identity.encode()).hexdigest()
    if evidence == "newer":
        agent._recontact_latest_inbound.return_value = (INBOUND, "2")
    if evidence == "other-account":
        store.self_id.return_value = "other"
    agent.pump_commands(store, {"cooldown": 0}, bridge=bridge)
    if evidence == "current":
        assert_receipt(bridge, "succeeded", CID + ":11")
        assert agent._send_text.call_args.kwargs["require_recipient"]
        assert agent._send_text.call_args.args[2] == CID
    else:
        agent._send_text.assert_not_called()
        assert_receipt(bridge, "failed")


@pytest.mark.parametrize("unsent", [True, False])
def test_recontact_only_defers_proven_pre_send_recipient_failure(setup, unsent):
    agent, store, bridge, command = setup
    identity = json.dumps([bridge.device_code, CID + ":1"], separators=(",", ":"))
    command.update(recontact_kind="text", content="方便来面试吗？",
                   recontact_inbound_source="bridge-inbound:" + sha256(identity.encode()).hexdigest())

    def blocked(*args, **kw):
        assert kw["message_id"] == "1"
        assert kw["recovery_dispatch"]
        kw["evidence"]["unsent"] = unsent
        return "blocked", agent._RECIPIENT_ALIAS_MISSING, ""

    agent._send_text.side_effect = blocked
    agent.pump_commands(store, {"cooldown": 0}, bridge=bridge)
    assert_receipt(bridge, "failed", reason="recontact-deferred:recipient_unverified" if unsent
                   else agent._RECIPIENT_ALIAS_MISSING)


def test_new_manual_outbound_before_paste_vetoes_opening_followup(setup, monkeypatch):
    agent, store, bridge, command = setup
    identity = json.dumps([bridge.device_code, CID + ":1"], separators=(",", ":"))
    command.update(recontact_kind="text", content="方便来面试吗？", recontact_opening_at=INBOUND + 9000,
                   recontact_attempt=2, recontact_inbound_source="bridge-inbound:" + sha256(identity.encode()).hexdigest())
    monkeypatch.setattr(agent, "_opening_turn_current", MagicMock(side_effect=[True, True, False]))
    monkeypatch.setattr(agent, "wal_signature", lambda *_: None)

    def guarded(*args, **kw):
        assert kw["prefer_opening"] is True
        assert not kw["authorize_before_paste"]()
        return "blocked", agent._RECIPIENT_BLOCKED, ""

    agent._send_text.side_effect = guarded
    agent.pump_commands(store, {"cooldown": 0}, bridge=bridge)
    assert_receipt(bridge, "failed", reason="开场后会话已变化")


def test_location_uses_text_sender_and_confirmed_target_receipt(setup):
    agent, store, bridge, command = setup
    assert agent.pump_commands(store, {"cooldown": 0}, bridge=bridge)["sent"] == 1
    assert_receipt(bridge, "succeeded", CID + ":11")
    args, kwargs = agent._send_text.call_args
    assert args == (store, "嘉宝", CID, command["content"])
    assert kwargs["require_recipient"] is True
    assert kwargs["authorize"]()
    agent.core_send.split_media_marks.assert_not_called()


def test_pending_main_reply_defers_only_recontact_claim(setup, monkeypatch):
    agent, store, bridge, command = setup
    monkeypatch.setattr(agent.rlog, "pending", MagicMock(return_value=[{"conv_id": "another"}]))
    bridge._request.side_effect = lambda method, path, body: {"command": None}
    assert agent.pump_commands(store, {"cooldown": 0}, bridge=bridge)["claimed"] == 0
    assert "interview_followup=1&defer_recontact=1" in bridge._request.call_args.args[1]
    agent._send_text.assert_not_called()


def test_new_main_backlog_vetoes_the_final_authorization(setup, monkeypatch):
    agent, store, bridge, command = setup
    assert agent.pump_commands(store, {"cooldown": 0}, bridge=bridge)["sent"] == 1
    authorize = agent._send_text.call_args.kwargs["authorize"]
    monkeypatch.setattr(agent.rlog, "pending", MagicMock(return_value=[{"conv_id": "another"}]))
    assert authorize() is False


def test_local_waiting_main_reply_defers_recontact_after_claim(setup, monkeypatch):
    agent, store, bridge, command = setup
    monkeypatch.setattr(agent.rlog, "queue_contact_state", lambda _cid: "waiting")
    assert agent.pump_commands(store, {"cooldown": 0}, bridge=bridge)["failed"] == 1
    assert_receipt(bridge, "failed", reason="recontact-deferred:normal_reply")
    agent._send_text.assert_not_called()


def test_followup_receipt_timeout_is_isolated_and_never_replays_ui(setup):
    agent, store, bridge, command = setup
    original = bridge._request.side_effect
    def timeout(method, path, body):
        if path.endswith("/receipts"):
            raise TimeoutError("receipt unavailable")
        return original(method, path, body)
    bridge._request.side_effect = timeout
    assert agent.pump_commands(store, {"cooldown": 0}, bridge=bridge)["sent"] == 1
    pending = agent.rlog.pending_manual_receipts(bridge.base_url, bridge.device_code)
    assert pending[0]["purpose"] == "recontact"
    assert pending[0]["status"] == "succeeded"
    assert agent.flush_manual_receipts(bridge, force=True) is True
    agent._last_claim_at = 0
    agent.pump_commands(store, {"cooldown": 0}, bridge=bridge)
    agent._send_text.assert_called_once()


def test_followup_receipts_yield_to_pending_main_reply(setup, monkeypatch):
    agent, store, bridge, command = setup
    agent.rlog.begin_manual_command(bridge.base_url, bridge.device_code, "prior", "lease", purpose="recontact")
    agent.rlog.finish_manual_command(bridge.base_url, bridge.device_code, "prior", "lease", "unknown", "")
    monkeypatch.setattr(agent.rlog, "pending", MagicMock(return_value=[{"conv_id": "another"}]))
    assert agent.flush_manual_receipts(bridge) is True
    bridge._request.assert_not_called()
    assert len(agent.rlog.pending_manual_receipts(bridge.base_url, bridge.device_code)) == 1


def test_followup_receipt_network_failure_does_not_retry_every_pending_item(setup):
    agent, store, bridge, command = setup
    for index in range(5):
        agent.rlog.begin_manual_command(bridge.base_url, bridge.device_code, "prior-"+str(index), "lease", purpose="recontact")
    bridge._request.side_effect = TimeoutError("offline")
    assert agent.flush_manual_receipts(bridge, force=True) is True
    assert bridge._request.call_count == 1


def test_same_second_new_local_reply_stops_recontact(setup):
    agent, store, bridge, command = setup
    encoded = json.dumps([bridge.device_code, CID + ":1"], separators=(",", ":")).encode()
    command["recontact_inbound_source"] = "bridge-inbound:" + sha256(encoded).hexdigest()
    agent._recontact_latest_inbound.return_value = (INBOUND, "2")
    assert agent.pump_commands(store, {"cooldown": 0}, bridge=bridge)["failed"] == 1
    assert_receipt(bridge, "failed", reason="来信已变化")
    agent._send_text.assert_not_called()


@pytest.mark.parametrize("revocation", ["account", "directory", "new_reply", "server"])
def test_recontact_never_sends_after_recipient_or_authorization_changes(setup, revocation):
    agent, store, bridge, command = setup
    if revocation == "account":
        command["recontact_account_id"] = "old-account"
    elif revocation == "directory":
        agent.find_data_dir.return_value = store.data_dir / "other"
    elif revocation == "new_reply":
        agent._recontact_latest_inbound.return_value = (INBOUND + 1000,"2")
    else:
        original = bridge._request.side_effect
        bridge._request.side_effect = lambda *args: {"ok": False} if args[1].endswith("/recontact-check") else original(*args)
    assert agent.pump_commands(store, {"cooldown": 0}, bridge=bridge)["failed"] == 1
    assert_receipt(bridge, "failed", reason={"account": "账号", "directory": "账号", "new_reply": "回复", "server": "授权"}[revocation])
    agent._send_text.assert_not_called()
    agent.core_send.paste_media.assert_not_called()


@pytest.mark.parametrize("correct_heading", [True, False])
def test_media_requires_a_verified_current_chat_and_a_unique_media_id(setup, tmp_path, monkeypatch, correct_heading):
    agent, store, bridge, command = setup
    item = tmp_path / "clip.mp4"
    item.write_bytes(b"demo")
    command["content"] = "dify-asset-1-" + agent.sha256(item.read_bytes()).hexdigest() + ".mp4"
    command["recontact_kind"] = "video"
    monkeypatch.setattr(agent.media_fetch, "ensure_media", MagicMock(return_value=(True, "")))
    monkeypatch.setattr(agent.media_fetch, "local_file", MagicMock(return_value=item))
    monkeypatch.setattr(agent, "_recipient_binding_enabled", False)
    monkeypatch.setattr(agent, "_recipient_heading", MagicMock(return_value=(1, b"chat")))
    monkeypatch.setattr(agent, "_resolve_recipient", MagicMock(return_value=("嘉宝", "")))
    monkeypatch.setattr(agent, "_recognize_recipient_heading", MagicMock(return_value="嘉宝" if correct_heading else "别人"))
    monkeypatch.setattr(agent, "_media_outbound_snapshot", MagicMock(side_effect=[{"10"}, {"10", "12"}]))
    stats = agent.pump_commands(store, {"cooldown": 0}, bridge=bridge)
    assert stats["sent"] == int(correct_heading)
    if correct_heading:
        assert_receipt(bridge, "succeeded", CID + ":12")
        agent.core_send.paste_media.assert_called_once()
    else:
        assert_receipt(bridge, "failed", reason="收件人")
        agent.core_send.paste_media.assert_not_called()
        assert agent._send_text.call_args.kwargs["open_only"] is True


def test_special_nickname_recontact_media_cannot_inherit_an_unverified_chat(setup, tmp_path, monkeypatch):
    agent, store, bridge, command = setup
    item = tmp_path / "picture.png"
    item.write_bytes(b"demo")
    command.update(nickname=":  )", recontact_kind="image",
                   content="dify-asset-1-" + sha256(item.read_bytes()).hexdigest() + ".png")
    store.contacts.return_value = {"candidate": command["nickname"]}
    monkeypatch.setattr(agent, "_recipient_ocr_enabled", False)
    monkeypatch.setattr(agent, "_resolve_recipient", MagicMock(return_value=("UniqueRemark42", "")))
    monkeypatch.setattr(agent, "_recipient_heading", MagicMock(return_value=(1, b"unverified-chat")))
    monkeypatch.setattr(agent.media_fetch, "ensure_media", MagicMock(return_value=(True, "")))
    monkeypatch.setattr(agent.media_fetch, "local_file", MagicMock(return_value=item))
    monkeypatch.setattr(agent, "_media_outbound_snapshot", MagicMock(side_effect=[set(), {"12"}]))

    assert agent.pump_commands(store, {"cooldown": 0}, bridge=bridge)["failed"] == 1
    assert_receipt(bridge, "failed", reason="收件人")
    assert agent._send_text.call_args.kwargs["open_only"] is True
    agent.core_send.paste_media.assert_not_called()


@pytest.mark.parametrize("search_matches", [True, False])
def test_media_can_open_the_verified_chat_without_sending_navigation_text(setup, tmp_path, monkeypatch, search_matches):
    agent, store, bridge, command = setup
    item = tmp_path / "picture.png"
    item.write_bytes(b"demo")
    command["content"] = "dify-asset-1-" + agent.sha256(item.read_bytes()).hexdigest() + ".png"
    command["recontact_kind"] = "image"
    monkeypatch.setattr(agent.media_fetch, "ensure_media", MagicMock(return_value=(True, "")))
    monkeypatch.setattr(agent.media_fetch, "local_file", MagicMock(return_value=item))
    monkeypatch.setattr(agent, "_send_text", agent.original_send_text)
    monkeypatch.setattr(agent, "_recipient_binding_enabled", False)
    monkeypatch.setattr(agent, "_resolve_recipient", MagicMock(return_value=("嘉宝", "")))
    search = (1, b"typed-search")
    old_chat = (1, b"old-chat", b"")
    expected_chat = (1, b"expected-chat", b"")
    monkeypatch.setattr(agent, "_recipient_search_field", MagicMock(side_effect=[(1, b"before"), search, search, None]))
    heading = iter((old_chat,))
    monkeypatch.setattr(agent, "_recipient_heading", lambda: next(heading, expected_chat))
    monkeypatch.setattr(agent, "_recognize_recipient_heading", lambda frame, _: (
        "嘉宝" if frame == expected_chat or (search_matches and frame == search) else "别人"
    ))
    monkeypatch.setattr(agent, "_media_outbound_snapshot", MagicMock(side_effect=[set(), {"12"}]))
    input_events = MagicMock()
    monkeypatch.setattr(agent.win, "tap", input_events)

    def open_without_sending(active_store, name, content, *, log, dry, verify_db, **options):
        assert dry is True and verify_db is False
        log("步骤0 前台就位")
        agent.win.tap("enter")
        log("步骤1 已进入会话")
        return {"ok": True, "detail": "DRY-RUN"}

    agent.core_send.send.side_effect = open_without_sending
    stats = agent.pump_commands(store, {"cooldown": 0}, bridge=bridge)
    assert stats["sent"] == int(search_matches)
    if search_matches:
        assert_receipt(bridge, "succeeded", CID + ":12")
        input_events.assert_called_once_with("enter")
        agent.core_send.paste_media.assert_called_once()
    else:
        assert_receipt(bridge, "failed", reason="会话")
        input_events.assert_not_called()
        agent.core_send.paste_media.assert_not_called()


def test_failure_reason_survives_a_lost_receipt_response(setup):
    agent, store, bridge, command = setup
    command["recontact_account_id"] = "old-account"
    original = bridge._request.side_effect

    def lose_receipt(*args):
        if args[1].endswith("/receipts"):
            raise TimeoutError("offline")
        return original(*args)

    bridge._request.side_effect = lose_receipt
    assert agent.pump_commands(store, {"cooldown": 0}, bridge=bridge)["failed"] == 1
    bridge._request.reset_mock()
    bridge._request.side_effect = original
    assert agent.flush_manual_receipts(bridge, force=True)
    assert_receipt(bridge, "failed", reason="账号")


def test_inbound_arriving_during_chat_selection_vetoes_final_enter(setup, monkeypatch):
    agent, store, bridge, _ = setup
    monkeypatch.setattr(agent, "_send_text", agent.original_send_text)
    monkeypatch.setattr(agent, "_resolve_recipient", MagicMock(return_value=("嘉宝", "")))
    monkeypatch.setattr(agent, "_recipient_heading", MagicMock(return_value=(1, b"chat", b"chat")))
    monkeypatch.setattr(agent, "_recognize_recipient_heading", MagicMock(return_value="嘉宝"))
    monkeypatch.setattr(agent, "_outbound_snapshot", MagicMock(return_value={}))
    input_events = MagicMock()
    monkeypatch.setattr(agent.win, "tap", input_events)
    stamp = ["before"]
    monkeypatch.setattr(agent, "wal_signature", lambda directory: tuple(stamp))
    agent._recontact_latest_inbound.side_effect = lambda *args: (INBOUND, "1") if stamp[0] == "before" else (INBOUND+1000, "2")

    def select_and_send(active_store, name, content, *, log, **options):
        log("步骤0 前台就位")
        agent.win.tap("enter")
        log("步骤1 已进入会话")
        stamp[0] = "after"
        log("步骤3 输入校验通过")
        agent.win.tap("enter")
        pytest.fail("Final Enter must be vetoed")

    agent.core_send.send.side_effect = select_and_send
    assert agent.pump_commands(store, {"cooldown": 0}, bridge=bridge)["failed"] == 1
    assert_receipt(bridge, "failed", reason="候选人已回复")
    input_events.assert_called_once_with("enter")


@pytest.mark.parametrize("phase", ["before_dispatch", "before_paste", "before_enter"])
def test_other_customer_inbound_yields_without_dispatch_or_losing_plan(setup, monkeypatch, phase):
    agent, store, bridge, _ = setup
    agent._last_reply_at = 1234
    monkeypatch.setattr(agent, "_send_text", agent.original_send_text)
    monkeypatch.setattr(agent, "_resolve_recipient", MagicMock(return_value=("嘉宝", "")))
    monkeypatch.setattr(agent, "_recipient_heading", MagicMock(return_value=(1,b"chat",b"chat")))
    monkeypatch.setattr(agent, "_recognize_recipient_heading", MagicMock(return_value="嘉宝"))
    monkeypatch.setattr(agent, "_outbound_snapshot", MagicMock(return_value={}))
    taps, hotkeys = MagicMock(), MagicMock()
    monkeypatch.setattr(agent.win,"tap",taps)
    monkeypatch.setattr(agent.win,"hotkey",hotkeys)
    stamp=["before"]
    monkeypatch.setattr(agent,"wal_signature",lambda directory:tuple(stamp))
    def refresh(*args):
        if stamp[0]=="after":
            agent.rlog.record_incoming({"id":"other-1","conv_id":"S:self_other","conv_name":"Other","text":"岗位工资多少","time":int(INBOUND/1000)})
        return True
    agent._recontact_scan_inbound.side_effect=refresh
    def sending(active_store,name,content,*,log,**options):
        if phase=="before_dispatch": stamp[0]="after"
        log("步骤0 前台就位")
        agent.win.tap("enter")
        log("步骤1 已进入会话")
        if phase=="before_paste":
            stamp[0]="after"
            agent.win.hotkey("ctrl","v")
        log("步骤3 输入校验通过")
        if phase=="before_enter": stamp[0]="after"
        agent.win.tap("enter")
        pytest.fail("Must not dispatch the message Enter")
    agent.core_send.send.side_effect=sending
    assert agent.pump_commands(store,{"cooldown":0},bridge=bridge)["failed"]==1
    assert_receipt(bridge,"failed",reason="recontact-deferred:normal_reply")
    assert taps.call_count==int(phase!="before_dispatch")
    assert agent._last_reply_at==1234
    assert agent.rlog.pending()[0]["conv_id"]=="S:self_other"


def test_cannot_read_latest_inbound_defers_only_the_claimed_followup(setup):
    agent,store,bridge,command=setup
    agent._recontact_scan_inbound.return_value=False
    assert agent.pump_commands(store,{"cooldown":0},bridge=bridge)["failed"]==1
    assert "defer_recontact=1" not in bridge._request.call_args_list[0].args[1]
    assert_receipt(bridge,"failed",reason="recontact-deferred:source_unavailable")
    agent._send_text.assert_not_called()


def test_uncertain_post_enter_result_never_becomes_a_deferral(setup):
    agent,store,bridge,command=setup
    def unknown(*args,**kwargs):
        agent.rlog.record_incoming({"id":"other-1","conv_id":"S:self_other","conv_name":"Other","text":"工资","time":int(INBOUND/1000)})
        kwargs["authorize"]()
        return "unknown","readback unavailable",""
    agent._send_text.side_effect=unknown
    agent.pump_commands(store,{"cooldown":0},bridge=bridge)
    assert_receipt(bridge,"unknown",reason="readback unavailable")
