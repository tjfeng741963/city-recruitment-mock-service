"""Appointment orchestration tests: desktop inputs are all stubbed."""
import json
import time
from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest
from tests.agent_loader import load_autopilot, load_reply_store

ACCOUNT = "1688858000000001"
PEER = "7881300000000002"
CID = f"S:{ACCOUNT}_{PEER}"
DESIRED = "张三13800138000"


@pytest.fixture
def setup(monkeypatch, tmp_path):
    agent = load_autopilot()
    agent.rlog = load_reply_store(tmp_path / "journal.db")
    agent._recipient_binding_enabled = False
    agent._last_reply_at = agent._last_claim_at = 0
    monkeypatch.setattr(agent, "refresh_store", lambda _store: None)
    monkeypatch.setattr(agent, "_hide_ghost_windows", lambda: 0)
    store = SimpleNamespace(self_id=lambda: ACCOUNT)
    current = {"remark": "旧备注"}
    def names(_store):
        remark = current["remark"]
        return {PEER: "小张"}, {PEER: (remark, "")}, {agent._recipient_key("小张"): {PEER}, agent._recipient_key(remark): {PEER}}
    monkeypatch.setattr(agent, "_recipient_names", names)
    def write(*args, **kwargs):
        assert kwargs["user_id"] == PEER
        current["remark"] = args[1]
        return True, "verified"
    action = MagicMock(side_effect=write)
    monkeypatch.setattr(agent.remark_ui, "set_remark", action)
    command = {"id":"appointment-cmd", "lease_token":"lease", "lease_until": (time.time()+60)*1000,
               "kind":"appointment_remark", "content":json.dumps({"account_id":ACCOUNT,"conversation_id":CID,"remark":DESIRED})}
    bridge = SimpleNamespace(base_url="http://bridge.test", device_code="device",enabled=True,
                             _request=MagicMock(return_value={"ok":True}),
                             claim=MagicMock(return_value=command),receipt=MagicMock(return_value={"ok":True}))
    return agent, store, bridge, command, current, action


def test_readback_authorizes_only_exact_account_and_customer(setup):
    agent,store,bridge,command,current,action=setup
    status,_,proof=agent._execute_appointment_remark(store,{"cooldown":0},bridge,command,lambda _:None)
    assert status=="succeeded"
    assert json.loads(proof)=={"account_id":ACCOUNT,"conversation_id":CID,"remark":DESIRED}
    action.assert_called_once()
    assert current["remark"]==DESIRED


def test_wrong_account_never_operates_ui(setup):
    agent,store,bridge,command,_,action=setup
    store.self_id=lambda:"other"
    assert agent._execute_appointment_remark(store,{"cooldown":0},bridge,command,lambda _:None)[0]=="failed"
    action.assert_not_called()


def test_nonunique_partial_search_and_duplicate_new_remark_are_blocked(setup,monkeypatch):
    agent,store,bridge,command,_,action=setup
    monkeypatch.setattr(agent,"_recipient_names",lambda _:({PEER:"小张","other":"旧备注同名"},{PEER:("旧备注","")},{"旧备注":{PEER}}))
    assert agent._execute_appointment_remark(store,{"cooldown":0},bridge,command,lambda _:None)[0]=="failed"
    action.assert_not_called()


def test_unknown_or_failed_readback_never_claims_success(setup):
    agent,store,bridge,command,_,action=setup
    action.side_effect=lambda *args,**kwargs:(True,"UI submitted")
    status,_,proof=agent._execute_appointment_remark(store,{"cooldown":0},bridge,command,lambda _:None)
    assert status=="unknown" and proof==""


def test_revoked_task_never_operates_ui(setup):
    agent,store,bridge,command,_,action=setup
    bridge._request.return_value={"ok":False}
    assert agent._execute_appointment_remark(store,{"cooldown":0},bridge,command,lambda _:None)[0]=="failed"
    action.assert_not_called()


def test_verified_existing_remark_is_read_only(setup):
    agent,store,bridge,command,current,action=setup
    current["remark"]=DESIRED
    assert agent._execute_appointment_remark(store,{"cooldown":0},bridge,command,lambda _:None)[0]=="succeeded"
    action.assert_not_called()


def test_command_journal_prevents_second_ui_execution_after_duplicate_claim(setup):
    agent,store,bridge,command,_,action=setup
    cfg={"cooldown":0,"dry_run":False}
    agent.pump_commands(store,cfg,bridge=bridge,wecom_state="online")
    assert bridge.receipt.call_args.args[2]=="succeeded"
    agent._last_claim_at=0
    agent.pump_commands(store,cfg,bridge=bridge,wecom_state="online")
    action.assert_called_once()
    assert bridge.receipt.call_count==1


def test_receipt_network_retry_does_not_repeat_ui(setup):
    agent,store,bridge,command,_,action=setup
    cfg={"cooldown":0,"dry_run":False}
    bridge.receipt.side_effect=[OSError("network"),{"ok":True}]
    agent.pump_commands(store,cfg,bridge=bridge,wecom_state="online")
    assert len(agent.rlog.pending_manual_receipts(bridge.base_url,bridge.device_code))==1
    assert agent.flush_manual_receipts(bridge,force=True)
    action.assert_called_once()
    assert bridge.receipt.call_args_list[0].args==bridge.receipt.call_args_list[1].args


def test_picker_after_appointment_claim_defers_without_changing_remark(setup):
    agent, store, bridge, command, current, action = setup
    cfg = {"cooldown": 0, "dry_run": False}
    agent.desktop_send_ready.side_effect = [(True, ""), (False, agent._RECIPIENT_PICKER_BLOCKED)]
    bridge.receipt.side_effect = [OSError("network"), {"ok": True}, {"ok": True}]
    assert agent.pump_commands(store, cfg, bridge=bridge, wecom_state="online") == {"claimed": 1, "sent": 0, "failed": 0}
    action.assert_not_called()
    assert current["remark"] == "旧备注"
    assert agent.flush_manual_receipts(bridge, force=True)
    assert bridge.receipt.call_args.args == (command["id"], "lease", "deferred", "", "recipient_picker_open")

    agent.desktop_send_ready.side_effect = None
    agent._last_claim_at = 0
    bridge.claim.return_value = {**command, "lease_token": "next-lease"}
    assert agent.pump_commands(store, cfg, bridge=bridge, wecom_state="online")["sent"] == 1
    action.assert_called_once()


def test_booking_receipt_failure_does_not_pause_other_automatic_replies(setup):
    agent,store,bridge,command,_,action=setup
    bridge.receipt.side_effect=OSError("network")
    cfg={"cooldown":0,"dry_run":False}
    agent.pump_commands(store,cfg,bridge=bridge,wecom_state="online")
    assert agent.flush_manual_receipts(bridge,force=True) is True
    assert len(agent.rlog.pending_manual_receipts(bridge.base_url,bridge.device_code))==1
    action.assert_called_once()


@pytest.mark.parametrize("change", ["none", "account", "remark", "authorization", "group", "wrong_chat"])
def test_appointment_notice_checks_remark_separately_and_targets_the_private_chat(setup, monkeypatch, change):
    """预约通知的授权闸门：备注、账号、授权接口、群归属任一不对就不发。

    2026-12 起 appointment_notice 装的是私聊通知全文（可能上百字），不能再拿
    content 去比对企微备注，核对值改由服务端在 claim payload 里单独下发
    appointment_remark。缺这个字段必须判失败，绝不退化成「不校验」。
    """
    agent,store,bridge,command,current,action=setup
    text = "【图片:x】张三13800138000"
    current["remark"] = DESIRED
    command.update(kind="appointment_notice",contact_id="R:registration" if change in {"group","wrong_chat"} else CID,
                   nickname="小张",content=text,
                   appointment_account_id=ACCOUNT,appointment_conversation_id=CID,appointment_remark=DESIRED)
    monkeypatch.setattr(agent,"_session_index",lambda _: {"小张":CID})
    monkeypatch.setattr(agent,"_group_source_stamp",lambda _: None)
    monkeypatch.setattr(agent,"_group_conversations",lambda *args: [] if change=="group" else [{"id":"R:registration","name":"报名群"}])
    monkeypatch.setattr(agent,"_outbound_snapshot",lambda *args,**kwargs: {})
    monkeypatch.setattr(agent.compat,"wait_clipboard_writable",lambda **kwargs: True)
    send = MagicMock(return_value=("sent","verified",f"{CID}:123"))
    monkeypatch.setattr(agent,"_send_text",send)
    if change=="account": store.self_id=lambda: "other"
    if change=="remark": current["remark"]="人工更正后的备注"
    if change=="authorization": bridge._request.return_value={"ok":False}
    agent.pump_commands(store,{"cooldown":0},bridge=bridge,wecom_state="online")
    if change=="none":
        assert send.call_args.args==(store,"小张",CID,text)
        assert bridge.receipt.call_args.args[2:]==("succeeded",f"{CID}:123")
    else:
        send.assert_not_called()
        assert bridge.receipt.call_args.args[2]=="failed"
    agent.core_send.split_media_marks.assert_not_called()
    agent.core_send.paste_media.assert_not_called()
    action.assert_not_called()


@pytest.mark.parametrize("scenario", ["sent", "wrong_account", "wrong_chat", "revoked_before_enter", "missing_readback"])
def test_appointment_location_uses_private_card_path_and_requires_readback(setup, monkeypatch, tmp_path, scenario):
    agent, store, bridge, command, current, _ = setup
    current["remark"] = DESIRED
    store.data_dir = tmp_path
    monkeypatch.setattr(agent, "find_data_dir", lambda: tmp_path)
    card = {"name": "东门", "address": "东门集合点", "lng": 113.3, "lat": 23.1}
    command.update(kind="appointment_location", contact_id=CID if scenario != "wrong_chat" else "R:other",
                   nickname="小张", content="[位置卡] 东门", appointment_account_id=ACCOUNT,
                   appointment_conversation_id=CID, appointment_remark=DESIRED,
                   attachment={"kind": "location", "account_id": ACCOUNT if scenario != "wrong_account" else "wrong", "location": card})
    proof = (CID, "verified")
    monkeypatch.setattr(agent, "_recipient_proof", proof)
    monkeypatch.setattr(agent, "_recipient_unchanged", lambda *_: True)
    monkeypatch.setattr(agent.compat, "wait_clipboard_writable", lambda **_kwargs: True)
    open_chat = MagicMock(return_value=("ready", "", ""))
    monkeypatch.setattr(agent, "_send_text", open_chat)
    monkeypatch.setattr(agent, "_location_outbound", MagicMock(side_effect=[{}, {"456": b"card"}] if scenario == "sent" else [{}, {}, {}, {}, {}]))
    monkeypatch.setattr(agent, "_matching_location", lambda body, expected: body == b"card" and expected == card)
    monkeypatch.setattr(agent.time, "sleep", lambda _: None)

    def send_card(_store, cid, lng, lat, address, name, *, authorize, authorize_enter, confirmed_frame, log):
        assert (cid, lng, lat, address, name) == (CID, 113.3, 23.1, "东门集合点", "东门")
        assert confirmed_frame is None
        assert authorize()
        if scenario == "revoked_before_enter":
            bridge._request.return_value = {"ok": False}
        return authorize_enter(), ""

    native = MagicMock(side_effect=send_card)
    monkeypatch.setattr(agent, "_send_location_to_recipient", native)
    agent.pump_commands(store, {"cooldown": 0}, bridge=bridge, wecom_state="online")
    if scenario == "sent":
        assert bridge.receipt.call_args.args[2:] == ("succeeded", f"{CID}:456")
    elif scenario in {"revoked_before_enter", "missing_readback"}:
        assert bridge.receipt.call_args.args[2] == "unknown"
    else:
        assert bridge.receipt.call_args.args[2] == "failed"
        native.assert_not_called()
        open_chat.assert_not_called()
        return
    native.assert_called_once()
    assert open_chat.call_args.kwargs["open_only"] is True


def test_dry_mode_never_claims_or_changes_remark(setup):
    agent,store,bridge,_,_,action=setup
    agent.pump_commands(store,{"cooldown":0,"dry_run":True},bridge=bridge,wecom_state="online")
    bridge.claim.assert_not_called()
    action.assert_not_called()
