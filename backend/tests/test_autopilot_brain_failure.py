from __future__ import annotations

import importlib.util
from pathlib import Path
from unittest.mock import MagicMock

import pytest

from tests.agent_loader import load_autopilot, stub_text_readback


@pytest.fixture
def agent(tmp_path, monkeypatch):
    module = load_autopilot()
    stub_text_readback(module, monkeypatch)
    spec = importlib.util.spec_from_file_location("isolated_reply_store", Path(module.__file__).with_name("reply_store.py"))
    records = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(records)
    records.DB_PATH = tmp_path / "reply_log.db"
    records.init()
    records.record_incoming({"id": 10, "conv_id": "S:customer", "conv_name": "Customer", "text": "salary?", "type": 2, "time": 100})
    monkeypatch.setattr(module, "rlog", records)
    module._brain = MagicMock()
    # 会话已播过开场：这些用例只测对话阶段的失败暂停
    monkeypatch.setattr(module, "_is_first_contact", lambda cid, seen: False)
    module._brain.chat.return_value = {"ok": True, "reply": "hi", "parts": ["hi"], "medias": [], "scene": "Agent", "detail": "ok"}
    module._last_reply_at = 0
    module.core_send.send.return_value = {"ok": True, "conversation_id": "S:customer", "detail": "sent"}
    return module


CFG = {"cooldown": 0, "reply_first": "1", "reply_next": "233", "brain": {"mode": "agent"}}


@pytest.mark.parametrize("picker_open", [True, False])
def test_recipient_failure_only_pauses_following_replies_while_picker_is_open(agent, picker_open):
    agent.rlog.record_incoming({"id": 11, "conv_id": "S:next", "conv_name": "Next", "text": "hours?", "type": 2, "time": 101})
    picker = False
    agent.desktop_send_ready.side_effect = lambda _: (False, "企微停在选人窗口，待回复已保留") if picker else (True, "")

    def send(_store, _name, cid, *_args, **_kwargs):
        nonlocal picker
        if cid == "S:customer":
            picker = picker_open
            return "blocked", agent._RECIPIENT_BLOCKED, ""
        return "sent", "已发送并回读确认", "22"

    agent._send_text = MagicMock(side_effect=send)
    first = agent.drain(MagicMock(), CFG)
    assert first["sent"] == (0 if picker_open else 1)
    states = {row["conv_id"]: row["status"] for row in agent.rlog.recent()}
    assert states == {"S:customer": "held", "S:next": "pending" if picker_open else "sent"}
    if picker_open:
        agent._brain.chat.assert_called_once()
        agent._send_text.assert_called_once()
        assert agent._reply_send_window_reason() == "recipient_picker_open"
        picker = False
        assert agent._reply_send_window_reason() == "ready"
        assert agent.drain(MagicMock(), CFG)["sent"] == 1


def test_picker_opening_during_generation_preserves_the_unsent_round(agent):
    reply = agent._brain.chat.return_value
    picker = False

    def generate(*_args, **_kwargs):
        nonlocal picker
        picker = True
        return reply

    agent._brain.chat.side_effect = generate
    agent.desktop_send_ready.side_effect = lambda _: (False, agent._RECIPIENT_PICKER_BLOCKED) if picker else (True, "")
    assert agent.drain(MagicMock(), CFG)["blocked"] == 1
    agent.core_send.send.assert_not_called()
    assert agent.rlog.recent()[0]["status"] == "pending"

    picker = False
    agent._brain.chat.side_effect = None
    assert agent.drain(MagicMock(), CFG)["sent"] == 1


@pytest.mark.parametrize("entry", ["scan", "bootstrap"])
@pytest.mark.parametrize("target", ["all", "Company"])
def test_inbound_registration_excludes_group_but_accepts_private_chat(agent, entry, target):
    messages = [
        {"id": 11, "conv_id": "R:work", "conv_name": "Company", "text": "工资多少", "type": 2, "time": agent.time.time()},
        {"id": 12, "conv_id": "S:customer", "conv_name": "Company", "text": "工资多少", "type": 2, "time": agent.time.time()},
    ]
    store = MagicMock()
    store.recent.return_value = messages
    with agent.rlog._conn() as db:
        db.execute("DELETE FROM reply_log")
    getattr(agent, entry)(store, {**CFG, "target": target, "backfill_hours": 1})
    assert [(row["conv_id"], row["message_id"]) for row in agent.rlog.recent()] == [("S:customer", "12")]


@pytest.mark.parametrize("reply_mode_enabled", [False, True])
def test_drain_skips_legacy_group_backlog_and_replies_to_private_chat(agent, monkeypatch, reply_mode_enabled):
    for mid in (11, 12):
        agent.rlog.record_incoming({"id": mid, "conv_id": "R:work", "conv_name": "Company", "text": "工资多少", "type": 2, "time": mid})
    with agent.rlog._conn() as db:
        db.execute("UPDATE reply_log SET msg_time=? WHERE conv_id='S:customer'", (agent.time.time(),))
    monkeypatch.setattr(agent, "_check_reply_mode", lambda *_: True)
    assert agent.drain(MagicMock(), {**CFG, "_reply_mode_enabled": reply_mode_enabled})["sent"] == 1
    assert {(row["conv_id"], row["status"]) for row in agent.rlog.recent()} == {("R:work", "skipped"), ("S:customer", "sent")}
    assert agent.rlog.pending() == []
    assert [call.args[1] for call in agent._brain.chat.call_args_list] == ["S:customer"]
    assert [call.kwargs["expect_id"] for call in agent.core_send.send.call_args_list] == ["S:customer"]


@pytest.mark.parametrize("route", ["auto", "opening", "opening_card_recovery", "node", "dify", "recontact"])
def test_automatic_send_blocks_group_before_desktop_input(agent, route):
    assert agent._send_text(MagicMock(), "Company", "R:work", "招聘回复", route=route, log_fn=MagicMock())[0] == "blocked"
    agent.core_send.send.assert_not_called()


def test_authorized_group_notice_still_uses_manual_send_route(agent):
    cid = "R:registration"
    agent.core_send.send.return_value = {"ok": True, "conversation_id": cid, "detail": "sent"}
    confirm = agent._send_text(MagicMock(), "报名群", cid, "报名通知", route="manual",
                               readback_before={}, log_fn=MagicMock())
    assert confirm[0] == "sent"
    assert confirm[2] == f"{cid}:1"
    agent.core_send.send.assert_called_once()


def test_automatic_media_and_location_block_group_before_desktop_input(agent, monkeypatch):
    card = MagicMock(return_value=(True, "sent"))
    monkeypatch.setattr(agent.location_card, "send_card", card)
    agent.core_send.paste_media.return_value = (True, "sent")
    assert agent._send_media(MagicMock(), "R:work", "asset.png", MagicMock(), route="auto")[0] == "blocked"
    assert agent._send_location_to_recipient(MagicMock(), "R:work", 113, 23, "地址", "面试点")[0] is False
    agent.core_send.paste_media.assert_not_called()
    card.assert_not_called()


def test_resuming_old_group_flow_stops_before_creating_trace_or_sending(agent, monkeypatch):
    state = MagicMock()
    monkeypatch.setattr(agent, "_flow_store", lambda: state)
    flow = {"nodes": [{"node_key": "intro", "parts": []}]}
    assert agent._run_flow(MagicMock(), CFG, "R:work", "Company", flow, node_key="intro") == "held"
    state.set_phase.assert_called_once()
    agent._brain.start_trace.assert_not_called()
    agent.core_send.send.assert_not_called()


def test_dify_passes_consecutive_messages_in_order_in_one_call(agent):
    agent._brain.reply_provider = "dify"
    agent.rlog.record_incoming({"id": 11, "conv_id": "S:customer", "conv_name": "Customer", "text": "only one shift?", "type": 2, "time": 101})
    assert agent.drain(MagicMock(), CFG)["sent"] == 1
    assert agent._brain.chat.call_args.args[0] == "salary?\nonly one shift?"


@pytest.mark.parametrize("first,last", [("张小明", "13800138000"), ("13800138000", "张小明")])
def test_agent_keeps_both_registration_messages_after_retry(agent, first, last):
    with agent.rlog._conn() as con:
        con.execute("UPDATE reply_log SET in_text=?", (first,))
    agent._brain.reply_provider = "agent"
    agent.rlog.record_incoming({"id": 11, "conv_id": "S:customer", "conv_name": "Customer", "text": last, "type": 2, "time": 100})
    success = agent._brain.chat.return_value
    agent._brain.chat.return_value = {"ok": False, "detail": "HTTP 503"}
    assert agent.drain(MagicMock(), CFG)["blocked"] == 1
    assert agent._brain.chat.call_args.args[0] == f"{first}\n{last}"
    agent.rlog.init()
    assert agent.rlog.retry_held() == 1
    agent._brain.chat.return_value = success
    assert agent.drain(MagicMock(), CFG)["sent"] == 1
    assert agent._brain.chat.call_args.args[0] == f"{first}\n{last}"


@pytest.mark.parametrize("response", [
    {"ok": False, "detail": "HTTP 503"},
    {"ok": False, "detail": "timeout"},
    {"ok": True, "parts": [], "medias": [], "detail": "空"},
    {"ok": True, "parts": ["   "], "medias": [], "detail": "空"},
    {},
])
def test_failed_or_empty_brain_response_holds_without_input_and_without_automatic_retry(agent, response):
    agent._brain.chat.return_value = response
    result = agent.drain(MagicMock(), CFG)
    assert result["blocked"] == 1
    agent.core_send.send.assert_not_called()
    agent.compat.wait_clipboard_writable.assert_not_called()
    assert agent.rlog.recent()[0]["status"] == "held"
    assert agent.rlog.recent()[0]["reply_text"] == ""
    assert "Agent 暂停" in agent.rlog.recent()[0]["error"]
    assert agent.rlog.pending() == []
    agent.drain(MagicMock(), CFG)
    agent._brain.chat.assert_called_once()


def test_brain_exception_is_held_and_can_be_explicitly_requeued(agent):
    agent._brain.chat.side_effect = TimeoutError("offline")
    agent.drain(MagicMock(), CFG)
    agent.core_send.send.assert_not_called()
    # Reinitializing the database leaves held entries out of the send queue.
    agent.rlog.init()
    assert agent.rlog.pending() == []
    assert agent.rlog.retry_held() == 1
    agent._brain.chat.side_effect = None
    agent._brain.chat.return_value = {"ok": True, "reply": "Actual agent answer", "parts": ["Actual agent answer"], "medias": [], "detail": "ok"}
    assert agent.drain(MagicMock(), CFG)["sent"] == 1
    assert agent.core_send.send.call_args.args[2] == "Actual agent answer"
    assert agent.rlog.recent()[0]["status"] == "sent"
    assert agent.rlog.retry_held() == 0


def test_non_text_message_is_held_without_calling_brain_or_sender(agent):
    with agent.rlog._conn() as con:
        con.execute("UPDATE reply_log SET in_text='',in_type=14")
    result = agent.drain(MagicMock(), CFG)
    assert result["blocked"] == 1
    agent._brain.chat.assert_not_called()
    agent.core_send.send.assert_not_called()
    assert agent.rlog.recent()[0]["status"] == "held"


def test_dry_run_does_not_mutate_held_or_sent_state(agent):
    agent._brain.chat.return_value = {"ok": False, "detail": "timeout"}
    assert agent.drain(MagicMock(), CFG, dry=True)["blocked"] == 1
    assert agent.rlog.recent()[0]["status"] == "pending"
    agent._brain.chat.return_value = {"ok": True, "reply": "answer", "parts": ["answer"], "medias": [], "detail": "ok"}
    assert agent.drain(MagicMock(), CFG, dry=True)["sent"] == 1
    assert agent.rlog.recent()[0]["status"] == "pending"
    agent.core_send.send.assert_not_called()


def test_fixed_mode_still_uses_configured_reply(agent):
    agent._brain = None
    cfg = {**CFG, "brain": {"mode": "fixed"}, "reply_first": "Configured fixed reply"}
    assert agent.drain(MagicMock(), cfg)["sent"] == 1
    assert agent.core_send.send.call_args.args[2] == "Configured fixed reply"


def test_agent_mode_without_initialized_brain_uses_configured_reply(agent):
    agent._brain = None
    assert agent.drain(MagicMock(), CFG)["sent"] == 1


def test_retry_held_cli_requeues_and_exits_without_initializing_store(agent, tmp_path, monkeypatch):
    agent.rlog.mark_held("10", "S:customer", "Agent 暂停，待人工处理：timeout")
    monkeypatch.setattr(agent, "ROOT", tmp_path)
    monkeypatch.setattr(agent.sys, "argv", ["autopilot.py", "--retry-held"])
    assert agent.main() == 0
    assert agent.rlog.pending()[0]["message_id"] == "10"
    agent.core_send.send.assert_not_called()
    agent.Store.assert_not_called()


@pytest.mark.parametrize("outcome", [
    {"ok": False, "detail": "发到了别的会话", "conversation_id": "S:other"},
    {"ok": True, "detail": "sent", "conversation_id": "S:other"},
    {"ok": True, "detail": "回读失败"},
])
def test_uncertain_landing_stops_parts_media_and_batch_without_requeue(agent, outcome):
    agent.rlog.record_incoming({"id": 11, "conv_id": "S:next", "conv_name": "Next", "text": "hello", "type": 2, "time": 101})
    agent._brain.chat.return_value = {"ok": True, "parts": ["first", "second"], "medias": [], "scene": "Agent"}
    agent.core_send.split_media_marks.side_effect = lambda text: (text, [("image", "test.png")])
    agent.core_send.send.return_value = outcome

    result = agent.drain(MagicMock(), CFG)

    assert result["unknown"] == 1
    agent.core_send.send.assert_called_once()
    agent.core_send.paste_media.assert_not_called()
    rows = {r["conv_id"]: r for r in agent.rlog.recent()}
    assert rows["S:customer"]["status"] == "unknown"
    assert rows["S:next"]["status"] == "pending"
    agent.rlog.init()
    assert [r["conv_id"] for r in agent.rlog.pending()] == ["S:next"]


def test_confirmed_first_part_is_not_replayed_when_second_part_fails(agent, monkeypatch):
    monkeypatch.setattr(agent.time, "sleep", lambda seconds: None)
    agent._brain.chat.return_value = {"ok": True, "parts": ["first", "second"], "medias": []}
    agent.core_send.send.side_effect = [
        {"ok": True, "conversation_id": "S:customer", "detail": "ok"},
        {"ok": False, "conversation_id": "", "detail": "抢不到前台"},
    ]

    assert agent.drain(MagicMock(), CFG)["unknown"] == 1
    assert agent.rlog.recent()[0]["status"] == "unknown"
    assert agent.rlog.queue_reply_recovery("S:customer", "10", reason="checked", operator="test") == "partial"
    agent.rlog.init()
    agent.drain(MagicMock(), CFG)
    assert [call.args[2] for call in agent.core_send.send.call_args_list] == ["first", "second"]
