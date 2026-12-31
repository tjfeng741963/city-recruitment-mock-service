"""Regressions for replies skipped while WeCom's new session name is blank."""

from __future__ import annotations

import os
import re
import sqlite3
import sys
import time
from contextlib import closing
from unittest.mock import MagicMock

import pytest

from tests.agent_loader import load_autopilot, load_reply_store


ACCOUNT = "self_account"
PEER = "customer_with_underscores"
CID = f"S:{ACCOUNT}_{PEER}"
LEGACY_SKIP = "会话没有可搜索的名字"
CFG = {"target": "all"}


class WeComSnapshot:
    def __init__(self, path):
        self.path = path
        self.data_dir = path
        self.account = ACCOUNT
        self.names = {PEER: "Asky"}
        self.recent_rows = []
        self.session_rows = [{"id": CID, "name": ""}]
        self.conversation_rows = []
        with closing(self._conn("user.db")) as conn, conn:
            conn.execute("CREATE TABLE external_user_relation_v3(user_id,real_remarks,remarks)")
        with closing(self._conn("session.db")) as conn, conn:
            conn.execute(
                "CREATE TABLE unread_conversation_table"
                "(conversation_id,begin_cursor,current_cursor,unread_count)"
            )
        with closing(self._conn("message.db")) as conn, conn:
            conn.execute(
                "CREATE TABLE message_table"
                "(conversation_id,sender_id,send_time,message_id INTEGER PRIMARY KEY,"
                "server_id,content_type,content)"
            )

    def _conn(self, name):
        conn = sqlite3.connect(self.path / name)
        conn.row_factory = sqlite3.Row
        return conn

    def self_id(self):
        return self.account

    def refresh(self):
        return {"failed": 0}

    def contacts(self):
        return dict(self.names)

    def sessions(self, limit=200, with_names=True):
        return self.session_rows if limit < 0 else self.session_rows[:limit]

    def recent(self, limit=60):
        return self.recent_rows[-limit:]

    def messages(self, conv_id, limit=100):
        return [row for row in self.conversation_rows if row["conv_id"] == conv_id][-limit:]

    def add(self, row):
        with closing(self._conn("message.db")) as conn, conn:
            conn.execute(
                "INSERT INTO message_table VALUES (?,?,?,?,?,?,?)",
                (
                    row["conv_id"], row["sender_id"], row["time"], row["id"],
                    row["id"] + 100, row["type"], row["text"],
                ),
            )
        self.conversation_rows.append(row)


def message(mid, stamp, *, cid=CID, sender=PEER, kind=2, text="你已添加了我"):
    return {
        "id": mid,
        "conv_id": cid,
        "conv_name": cid,
        "sender_id": sender,
        "is_self": sender == ACCOUNT,
        "type": kind,
        "text": text,
        "time": stamp,
    }


def skip_for_missing_name(ledger, row):
    assert ledger.record_incoming(row)
    ledger.mark_skipped(row["id"], row["conv_id"], LEGACY_SKIP)


@pytest.mark.parametrize("bound", [False, True])
@pytest.mark.parametrize("claimed", [None, "current", "reverse_sending", "reverse_unknown"])
def test_canvas_opening_retries_same_inbound_after_recipient_becomes_searchable(client, monkeypatch, tmp_path, bound, claimed):
    agent, store, ledger = client
    stamp = int(time.time()) - 10
    inbound = message(1, stamp, text="岗位还有吗")
    store.add(inbound)
    assert ledger.record_incoming(inbound)
    brain = MagicMock(reply_provider="agent")
    brain.flow.return_value = {"nodes": [{"node_key": "entry", "await_reply": True,
                                         "parts": [{"body": "招聘开场", "delay_ms": 0}]}]}
    state = agent.flow_state_mod.FlowState(tmp_path / "flow.db")
    sent = []

    def dispatch(_store, _name, _cid, body, *, dispatch_guard, recovery_dispatch, **kwargs):
        assert recovery_dispatch and dispatch_guard()
        sent.append(body)
        return "sent", "confirmed", "2"

    monkeypatch.setattr(agent, "_brain", brain)
    monkeypatch.setattr(agent, "_flow_state", state)
    monkeypatch.setattr(agent, "GREET_STATE", tmp_path / ".greeted.json")
    monkeypatch.setattr(agent, "_send_text", dispatch)
    monkeypatch.setattr(agent, "desktop_send_ready", lambda *_: (True, ""))
    monkeypatch.setattr(agent.remote_cfg, "takeover_sessions", set)
    monkeypatch.setattr(agent.remote_cfg, "abandoned_sessions", set)
    monkeypatch.setattr(agent, "_sequence_block_reason", lambda *_: agent._RECIPIENT_BLOCKED)

    assert agent.drain(store, {**CFG, "cooldown": 0})["blocked"] == 1
    assert ledger.recipient_blocked(CID)["message_id"] == "1"
    assert state.get(CID)["phase"] == "idle"
    assert state.outbox(CID) == []
    if claimed:
        claimed_cid = CID if claimed == "current" else f"S:{PEER}_{ACCOUNT}"
        assert state.claim_step(claimed_cid, "entry", 0, body="招聘开场")
        if claimed == "reverse_unknown":
            state.mark_outbox(claimed_cid, "entry", 0, "unknown", "")

    monkeypatch.setattr(agent, "_sequence_block_reason", lambda *_: "")
    if bound:
        with closing(store._conn("user.db")) as conn, conn:
            conn.execute("INSERT INTO external_user_relation_v3 VALUES (?,?,?)", (PEER, "Asky", ""))
        monkeypatch.setattr(agent, "_recipient_binding_enabled", True)
        monkeypatch.setattr(agent.remote_cfg, "recipient_binding_account_active", lambda account: account == ACCOUNT)
        monkeypatch.setattr(agent.remote_cfg, "recipient_bindings", lambda _: {CID: {"status": "verified", "remark": "Asky"}})

    agent.drain(store, {**CFG, "cooldown": 0})
    agent.drain(store, {**CFG, "cooldown": 0})

    if claimed:
        assert sent == []
        assert state.get(CID)["phase"] == "idle"
        assert ledger.recent()[0]["status"] == "held"
    else:
        assert sent == ["招聘开场"]
        assert state.get(CID)["phase"] == "awaiting"


@pytest.mark.parametrize("interrupt_after_ledger", [False, True])
@pytest.mark.parametrize("unsafe_state", [None, "claimed", "different_inbound", "legacy_hold"])
def test_opening_recipient_hold_survives_interrupted_state_writes(client, monkeypatch, tmp_path, interrupt_after_ledger, unsafe_state):
    agent, store, ledger = client
    inbound = message(1, int(time.time()) - 10, text="岗位还有吗")
    store.add(inbound)
    assert ledger.record_incoming(inbound)
    brain = MagicMock(reply_provider="agent")
    brain.flow.return_value = {"nodes": [{"node_key": "entry", "await_reply": True,
                                         "parts": [{"body": "招聘开场", "delay_ms": 0}]}]}
    state = agent.flow_state_mod.FlowState(tmp_path / "flow.db")
    sent = []

    def dispatch(_store, _name, _cid, body, *, dispatch_guard, recovery_dispatch, **kwargs):
        assert recovery_dispatch and dispatch_guard()
        sent.append(body)
        return "sent", "confirmed", "2"

    monkeypatch.setattr(agent, "_brain", brain)
    monkeypatch.setattr(agent, "_flow_state", state)
    monkeypatch.setattr(agent, "GREET_STATE", tmp_path / ".greeted.json")
    monkeypatch.setattr(agent, "_send_text", dispatch)
    monkeypatch.setattr(agent, "desktop_send_ready", lambda *_: (True, ""))
    monkeypatch.setattr(agent.remote_cfg, "takeover_sessions", set)
    monkeypatch.setattr(agent.remote_cfg, "abandoned_sessions", set)
    monkeypatch.setattr(agent, "_sequence_block_reason", lambda *_: agent._RECIPIENT_BLOCKED)
    original = ledger.mark_recipient_blocked

    def interrupt(*args, **kwargs):
        if interrupt_after_ledger:
            assert original(*args, **kwargs)
        raise KeyboardInterrupt

    monkeypatch.setattr(ledger, "mark_recipient_blocked", interrupt)
    with pytest.raises(KeyboardInterrupt):
        agent.drain(store, {**CFG, "cooldown": 0})
    assert state.get(CID)["phase"] == "held"
    assert state.outbox(CID) == []
    if unsafe_state == "claimed":
        assert state.claim_step(CID, "entry", 0, body="招聘开场")
    elif unsafe_state == "different_inbound":
        state.update(CID, last_inbound_id="different-message")
    elif unsafe_state == "legacy_hold":
        state.set_phase(CID, "held", error=agent._RECIPIENT_BLOCKED)

    monkeypatch.setattr(ledger, "mark_recipient_blocked", original)
    monkeypatch.setattr(agent, "_sequence_block_reason", lambda *_: "")
    for _ in range(3):
        agent.drain(store, {**CFG, "cooldown": 0})

    if unsafe_state:
        assert sent == []
        assert ledger.recent()[0]["status"] == "held"
    else:
        assert sent == ["招聘开场"]
        assert state.get(CID)["phase"] == "awaiting"


@pytest.mark.parametrize("interrupt_after_ledger", [False, True])
@pytest.mark.parametrize("delivery", ["none", "sent", "unknown", "manual_outbound", "reverse_sending", "reverse_unknown"])
def test_interrupted_opening_recovers_latest_inbound_without_duplicate_delivery(
    client, monkeypatch, tmp_path, interrupt_after_ledger, delivery,
):
    agent, store, ledger = client
    stamp = int(time.time()) - 30
    first = message(1, stamp, text="岗位还有吗")
    store.add(first)
    assert ledger.record_incoming(first)
    brain = MagicMock(reply_provider="agent")
    brain.flow.return_value = {"nodes": [{"node_key": "entry", "await_reply": True,
                                         "parts": [{"body": "招聘开场", "delay_ms": 0}]}]}
    state = agent.flow_state_mod.FlowState(tmp_path / "flow.db")
    sent = []

    def dispatch(_store, _name, _cid, body, *, dispatch_guard, recovery_dispatch, **kwargs):
        assert recovery_dispatch and dispatch_guard()
        sent.append(body)
        return "sent", "confirmed", "3"

    monkeypatch.setattr(agent, "_brain", brain)
    monkeypatch.setattr(agent, "_flow_state", state)
    monkeypatch.setattr(agent, "GREET_STATE", tmp_path / ".greeted.json")
    monkeypatch.setattr(agent, "_send_text", dispatch)
    monkeypatch.setattr(agent, "desktop_send_ready", lambda *_: (True, ""))
    monkeypatch.setattr(agent.remote_cfg, "takeover_sessions", set)
    monkeypatch.setattr(agent.remote_cfg, "abandoned_sessions", set)
    monkeypatch.setattr(agent, "_sequence_block_reason", lambda *_: agent._RECIPIENT_BLOCKED)
    original = ledger.mark_recipient_blocked

    def interrupt(*args, **kwargs):
        if interrupt_after_ledger:
            assert original(*args, **kwargs)
        raise KeyboardInterrupt

    monkeypatch.setattr(ledger, "mark_recipient_blocked", interrupt)
    with pytest.raises(KeyboardInterrupt):
        agent.drain(store, {**CFG, "cooldown": 0})
    if delivery in ("sent", "unknown"):
        assert state.claim_step(CID, "entry", 0, body="招聘开场")
        state.mark_outbox(CID, "entry", 0, delivery, "")
    if delivery in ("reverse_sending", "reverse_unknown"):
        reverse = f"S:{PEER}_{ACCOUNT}"
        assert state.claim_step(reverse, "entry", 0, body="招聘开场")
        if delivery == "reverse_unknown":
            state.mark_outbox(reverse, "entry", 0, "unknown", "")
    if delivery == "manual_outbound":
        store.add(message(3, stamp + 1, sender=ACCOUNT, text="人工回复"))
    latest = message(2, stamp + 2, text="请问工作地点在哪里")
    store.add(latest)
    assert ledger.record_incoming(latest)
    monkeypatch.setattr(ledger, "mark_recipient_blocked", original)
    monkeypatch.setattr(agent, "_sequence_block_reason", lambda *_: "")

    for _ in range(4):
        agent.drain(store, {**CFG, "cooldown": 0})

    if delivery == "none":
        assert sent == ["招聘开场"]
        assert state.get(CID)["last_inbound_id"] == "2"
        assert state.get(CID)["phase"] == "awaiting"
    else:
        assert sent == []
        assert ledger.recent()[0]["status"] == "held"


@pytest.fixture
def client(monkeypatch, tmp_path):
    agent = load_autopilot()
    ledger = load_reply_store(tmp_path / "reply.db")
    monkeypatch.setattr(agent, "rlog", ledger)
    return agent, WeComSnapshot(tmp_path), ledger


def _short_nickname_drain(client, monkeypatch, tmp_path, nickname, question="岗位还有吗", *, waiting=False):
    """短昵称 + 另一位候选人各一条来信，跑一轮 drain。"""
    agent, store, ledger = client
    other, cid = "other_peer", f"S:{ACCOUNT}_other_peer"
    store.names = {PEER: nickname, other: "另一位候选人"}
    stamp = int(time.time()) - 30
    for row in (
        {**message(1, stamp, text=question), "conv_name": nickname},
        {**message(2, stamp + 1, cid=cid, sender=other, text="在哪里上班？"), "conv_name": store.names[other]},
    ):
        store.add(row)
        assert ledger.record_incoming(row)
    brain = MagicMock(reply_provider="agent")
    brain.flow.return_value = {"nodes": []}
    brain.chat.return_value = {"ok": True, "reply": "请看岗位地址。", "trace_id": "reply-trace"}
    if waiting:
        brain.chat.side_effect = [
            {"ok": False, "code": "reply_mode_pending", "detail": "appointment_inbound_pending"},
            brain.chat.return_value, brain.chat.return_value,
        ]
    send = MagicMock(return_value=("sent", "confirmed", "3"))
    monkeypatch.setattr(agent, "_brain", brain)
    monkeypatch.setattr(agent, "_guard_recipient", True)
    monkeypatch.setattr(agent, "_send_text", send)
    monkeypatch.setattr(agent, "_flow_state", agent.flow_state_mod.FlowState(tmp_path / "flow.db"))
    monkeypatch.setattr(agent, "GREET_STATE", tmp_path / ".greeted.json")
    agent._save_greeted({CID, cid})
    monkeypatch.setattr(agent.remote_cfg, "takeover_sessions", set)
    monkeypatch.setattr(agent.remote_cfg, "abandoned_sessions", set)

    result = agent.drain(store, {**CFG, "cooldown": 0})
    return store, ledger, brain, send, cid, result


def test_appointment_inbound_pending_only_defers_this_chat(client, monkeypatch, tmp_path):
    store, ledger, brain, send, other, result = _short_nickname_drain(
        client, monkeypatch, tmp_path, "甚", question="可以", waiting=True)
    assert (result["blocked"], result["sent"]) == (1, 1)
    assert send.call_args.args[2] == other
    assert client[0].drain(store, {**CFG, "cooldown": 0})["sent"] == 1
    assert brain.chat.call_args.args == ("可以", CID)
    assert [call.args[2] for call in send.call_args_list] == [other, CID]


@pytest.mark.parametrize("nickname", ["风", "A", "Z.", "😔", "   "])
def test_unique_short_nickname_replies_to_its_own_conversation(client, monkeypatch, tmp_path, nickname):
    """2026-12-14 e97172a：本机唯一的单字/符号/表情昵称允许原样作为搜索词。

    旧实现把这类昵称一律 held；新规则只在同名或互为子串（「青」与「青冥」）时
    仍 held，见 backend/tests/test_recipient_search_signature.py。这里锁端到端结果：
    回复落到本人的会话，而不是被拦在队列里等人工。
    """
    store, ledger, brain, send, cid, result = _short_nickname_drain(
        client, monkeypatch, tmp_path, nickname)

    assert (result["blocked"], result["sent"]) == (0, 1)
    brain.chat.assert_called_once()
    assert brain.chat.call_args.args == ("岗位还有吗", CID)
    send.assert_called_once()
    assert send.call_args.args[2] == CID
    assert ledger.recipient_blocked(CID) is None


def test_blank_short_nickname_only_holds_its_own_reply_before_calling_agent(client, monkeypatch, tmp_path):
    """全空白昵称且只有通用问候，缺少独有证据时不影响其他会话。"""
    store, ledger, brain, send, cid, result = _short_nickname_drain(
        client, monkeypatch, tmp_path, "   ", question="你好")

    assert (result["blocked"], result["sent"]) == (1, 1)
    brain.chat.assert_called_once()
    assert brain.chat.call_args.args == ("在哪里上班？", cid)
    send.assert_called_once()
    assert send.call_args.args[2] == cid
    held = ledger.recipient_blocked(CID)
    assert (held["last_step"], held["attempts"], held["in_text"]) == ("recipient-blocked", 0, "你好")


@pytest.mark.parametrize("pinned", [True, False])
def test_opening_losing_its_search_name_after_reservation_does_not_stop_next_contact(client, monkeypatch, tmp_path, pinned):
    agent, store, ledger = client
    other, cid = "other_peer", f"S:{ACCOUNT}_other_peer"
    store.names = {PEER: "FirstCustomer", other: "SecondCustomer"}
    stamp = int(time.time()) - 30
    trigger = {**message(1, stamp, kind=1011, text=""), "id": f"contact-added:{CID}", "conv_name": "FirstCustomer"}
    inbound = {**message(2, stamp + 1, cid=cid, sender=other, text="在哪里上班？"), "conv_name": "SecondCustomer"}
    assert ledger.record_incoming(trigger)
    store.add(inbound)
    assert ledger.record_incoming(inbound)
    brain = MagicMock(reply_provider="agent")
    brain.flow.return_value = {"nodes": []}
    brain.opening.return_value = {"ok": True, "items": [{"seq": 1, "kind": "text", "content": "招聘开场"}]}
    brain.opening_state.return_value = {"ok": True, "sent": False}
    brain.chat.return_value = {"ok": True, "reply": "请看岗位地址。", "trace_id": "reply-trace"}
    original = agent._send_text
    sent = []

    def dispatch(store, name, target, body, **kwargs):
        if target == CID:
            # 2026-12-15：昵称变成纯标点「¯」，企微搜索不可靠，仍然 held。
            # 这样只拦住 PEER，不会连累下一位候选人（同名/互为子串已不再拦）。
            store.names[PEER] = "¯"
            store.names["rival_peer"] = "¯"
            return original(store, name, target, body, **kwargs)
        sent.append(target)
        return "sent", "confirmed", "3"

    monkeypatch.setattr(agent, "_brain", brain)
    monkeypatch.setattr(agent, "_guard_recipient", True)
    monkeypatch.setattr(agent, "_send_text", dispatch)
    monkeypatch.setattr(agent, "_flow_state", agent.flow_state_mod.FlowState(tmp_path / "flow.db"))
    monkeypatch.setattr(agent, "GREET_STATE", tmp_path / ".greeted.json")
    monkeypatch.setattr(agent.remote_cfg, "takeover_sessions", set)
    monkeypatch.setattr(agent.remote_cfg, "abandoned_sessions", set)
    agent._save_greeted({cid})

    if pinned:
        ledger.queue_context(ACCOUNT, "run")
        row = next(r for r in ledger.queue_snapshot(ACCOUNT)["items"] if r["conv_id"] == CID)
        request = {"id": "pin", "account_id": ACCOUNT, "epoch": "run", "conv_id": CID,
                   "version": row["version"], "created_at": time.time() * 1000, "action": "top"}
        assert ledger.apply_queue_control(request, ACCOUNT, "run")["status"] == "applied"

    result = agent.drain(store, {**CFG, "cooldown": 0})

    assert (result["blocked"], result["sent"]) == (int(pinned), 1)
    if not pinned:
        assert ledger.pending()[0]["conv_id"] == CID
        assert agent.drain(store, {**CFG, "cooldown": 0})["blocked"] == 1
    assert sent == [cid]
    assert ledger.recipient_blocked(CID)["attempts"] == 0
    agent.core_send.send.assert_not_called()


@pytest.mark.parametrize("intervening_reply", [False, True])
def test_recovered_canvas_opening_rechecks_history_at_first_dispatch_only(client, monkeypatch, tmp_path, intervening_reply):
    agent, store, ledger = client
    stamp = int(time.time()) - 10
    inbound = message(1, stamp, text="岗位还有吗")
    store.add(inbound)
    assert ledger.record_incoming(inbound)
    assert ledger.mark_recipient_blocked(1, CID, agent._RECIPIENT_ALIAS_MISSING)
    brain = MagicMock(reply_provider="agent")
    brain.flow.return_value = {"nodes": [{"node_key": "entry", "await_reply": True, "parts": [
        {"body": "招聘开场", "delay_ms": 0}, {"body": "上班地点", "delay_ms": 0},
    ]}]}
    sent = []

    def dispatch(_store, _name, _cid, body, *, dispatch_guard, recovery_dispatch, evidence, **kwargs):
        assert recovery_dispatch
        if not sent and intervening_reply:
            store.add(message(2, stamp + 1, sender=ACCOUNT, text="人工已经回复"))
            assert not dispatch_guard()
            evidence["deferred"] = "round_changed"
            return "blocked", "来信、账号或回复配置已变化，停止旧回复", ""
        if not sent:
            assert dispatch_guard()
            store.add(message(2, stamp + 1, sender=ACCOUNT, text=body))
        else:
            assert dispatch_guard is None
        sent.append(body)
        return "sent", "confirmed", "2"

    state = agent.flow_state_mod.FlowState(tmp_path / "flow.db")
    monkeypatch.setattr(agent, "_brain", brain)
    monkeypatch.setattr(agent, "_flow_state", state)
    monkeypatch.setattr(agent, "GREET_STATE", tmp_path / ".greeted.json")
    monkeypatch.setattr(agent, "_send_text", dispatch)
    monkeypatch.setattr(agent.remote_cfg, "takeover_sessions", set)
    monkeypatch.setattr(agent.remote_cfg, "abandoned_sessions", set)

    result = agent.drain(store, {**CFG, "cooldown": 0})

    if intervening_reply:
        assert sent == []
        assert (result["blocked"], ledger.recent()[0]["status"]) == (1, "held")
        assert state.get(CID)["phase"] == "expired"
    else:
        assert sent == ["招聘开场", "上班地点"]
        assert state.get(CID)["phase"] == "awaiting"


@pytest.mark.parametrize("change", [None, "collision", "already-replied", "newer-inbound", "newer-media"])
def test_recovered_contact_uses_current_primary_remark_for_the_unanswered_turn(client, change):
    agent, store, ledger = client
    stamp = int(time.time()) - 10
    store.names = {PEER: "Z."}
    row = {**message(1, stamp, text="岗位还有吗"), "conv_name": "Z."}
    store.add(row)
    assert ledger.record_incoming(row)
    assert ledger.mark_recipient_blocked(1, CID, agent._RECIPIENT_BLOCKED)
    with closing(store._conn("user.db")) as conn, conn:
        conn.execute("INSERT INTO external_user_relation_v3 VALUES (?,?,?)", (PEER, "岗位咨询专用备注", ""))
    if change == "collision":
        store.session_rows.append({"id": "R:competing", "name": "岗位咨询专用备注群"})
    elif change == "already-replied":
        store.add(message(2, stamp + 1, sender=ACCOUNT))
    elif change == "newer-inbound":
        store.add(message(2, stamp + 1, text="又有新问题"))
    elif change == "newer-media":
        store.add(message(2, stamp + 1, kind=38, text=""))

    agent._recover_missing_direct_names(store, CFG, ACCOUNT)
    agent._recover_missing_direct_names(store, CFG, ACCOUNT)

    if change in ("already-replied", "newer-inbound", "newer-media"):
        assert ledger.pending() == []
    else:
        # None 和 collision（备注与群名互为子串）都不再判冲突，正常排队恢复
        assert [(r["message_id"], r["last_step"]) for r in ledger.pending()] == [("1", "name-recovery-queued")]


@pytest.mark.parametrize("binding_status", ["verified", "needs_confirmation"])
def test_queued_local_recovery_can_adopt_a_verified_binding(client, monkeypatch, tmp_path, binding_status):
    agent, store, ledger = client
    stamp = int(time.time()) - 10
    remark = "岗位咨询专用备注"
    store.names = {PEER: "Z."}
    row = {**message(1, stamp, text="岗位还有吗"), "conv_name": "Z."}
    store.add(row)
    assert ledger.record_incoming(row)
    assert ledger.mark_recipient_blocked(1, CID, agent._RECIPIENT_ALIAS_MISSING)
    with closing(store._conn("user.db")) as conn, conn:
        conn.execute("INSERT INTO external_user_relation_v3 VALUES (?,?,?)", (PEER, remark, ""))
    bindings = {}
    monkeypatch.setattr(agent, "_recipient_binding_enabled", True)
    monkeypatch.setattr(agent.remote_cfg, "recipient_binding_account_active", lambda account: account == ACCOUNT)
    monkeypatch.setattr(agent.remote_cfg, "recipient_bindings", lambda _: bindings)
    monkeypatch.setattr(agent.remote_cfg, "takeover_sessions", set)
    monkeypatch.setattr(agent.remote_cfg, "abandoned_sessions", set)
    agent._recover_missing_direct_names(store, CFG, ACCOUNT)
    assert ledger.pending()[0]["last_step"] == "name-recovery-queued"
    bindings[CID] = {"status": binding_status, "remark": remark}

    brain = MagicMock(reply_provider="agent")
    brain.flow.return_value = {"nodes": []}
    brain.chat.return_value = {"ok": True, "reply": "还有岗位。", "trace_id": "reply-trace"}
    send = MagicMock(return_value=("sent", "confirmed", "2"))
    monkeypatch.setattr(agent, "_brain", brain)
    monkeypatch.setattr(agent, "_send_text", send)
    monkeypatch.setattr(agent, "_flow_state", agent.flow_state_mod.FlowState(tmp_path / "flow.db"))
    monkeypatch.setattr(agent, "GREET_STATE", tmp_path / ".greeted.json")
    agent._save_greeted({CID})
    cfg = {**CFG, "cooldown": 0}

    if binding_status != "verified":
        agent.drain(store, cfg)
        send.assert_not_called()
        assert ledger.recipient_blocked(CID)["message_id"] == "1"
        bindings[CID] = {"status": "verified", "remark": remark}

    assert agent.drain(store, cfg)["sent"] == 1
    assert agent.drain(store, cfg)["sent"] == 0
    send.assert_called_once()
    assert send.call_args.args[1:4] == (remark, CID, "还有岗位。")


def test_new_contact_recovery_waits_for_reverse_id_welcome(client, monkeypatch, tmp_path):
    agent, store, ledger = client
    reverse_cid = f"S:{PEER}_{ACCOUNT}"
    trigger = {"message_id": f"contact-added:{CID}", "in_type": 1011, "in_text": "",
               "msg_time": int(time.time()) - 10}
    monkeypatch.setattr(agent, "find_data_dir", lambda: tmp_path)
    monkeypatch.setattr(agent, "GREET_STATE", tmp_path / ".greeted.json")
    ledger.begin_welcome(reverse_cid, f"contact-added:{reverse_cid}", True)

    assert agent._missing_name_recovery_history(store, ACCOUNT, CID, trigger) is None


@pytest.mark.parametrize("existing_outbound", [False, True])
def test_empty_new_contact_event_resumes_with_existing_remark_without_repeating_opening(
        client, monkeypatch, tmp_path, existing_outbound):
    agent, store, ledger = client
    stamp = int(time.time()) - 10
    trigger = {**message(1, stamp, kind=1011, text=""), "id": f"contact-added:{CID}", "conv_name": "¯"}
    # 2026-12-15：同名/互为子串已不再拦发送，这里用纯标点昵称「¯」让会话
    # 仍处于「没有可搜索名称」状态。本用例验证「无名称时 held，补上备注后
    # 恢复且不重复开场」。
    store.names = {PEER: "¯", "twin_peer": "¯"}
    assert ledger.record_incoming(trigger)
    brain = MagicMock(reply_provider="agent")
    brain.flow.return_value = {"nodes": []}
    brain.opening.return_value = {"ok": True, "items": [{"seq": 1, "kind": "text", "content": "招聘开场"}]}
    brain.opening_state.return_value = {"ok": True, "sent": False}
    send = MagicMock(return_value=("sent", "confirmed", "3"))
    monkeypatch.setattr(agent, "_brain", brain)
    monkeypatch.setattr(agent, "_guard_recipient", True)
    monkeypatch.setattr(agent, "_send_text", send)
    monkeypatch.setattr(agent, "find_data_dir", lambda: tmp_path)
    monkeypatch.setattr(agent, "_flow_state", agent.flow_state_mod.FlowState(tmp_path / "flow.db"))
    monkeypatch.setattr(agent, "GREET_STATE", tmp_path / ".greeted.json")
    monkeypatch.setattr(agent.remote_cfg, "takeover_sessions", set)
    monkeypatch.setattr(agent.remote_cfg, "abandoned_sessions", set)

    assert agent.drain(store, {**CFG, "cooldown": 0})["blocked"] == 1
    send.assert_not_called()
    brain.opening.assert_not_called()
    with closing(store._conn("user.db")) as conn, conn:
        conn.execute("INSERT INTO external_user_relation_v3 VALUES (?,?,?)", (PEER, "岗位咨询专用备注", ""))
    if existing_outbound:
        store.add(message(2, stamp + 1, sender=ACCOUNT, text="人工已经打招呼"))

    for _ in range(2):
        agent.drain(store, {**CFG, "cooldown": 0})

    brain.chat.assert_not_called()
    if existing_outbound:
        send.assert_not_called()
    else:
        send.assert_called_once()
        assert send.call_args.args[1:4] == ("岗位咨询专用备注", CID, "招聘开场")


@pytest.mark.parametrize("reverse_members", [False, True])
def test_recent_scan_resolves_a_missing_direct_name_from_the_exact_peer(client, reverse_members):
    agent, store, ledger = client
    cid = f"S:{PEER}_{ACCOUNT}" if reverse_members else CID
    store.recent_rows = [message(1, int(time.time()), cid=cid)]

    assert agent.scan(store, {"target": "Asky"}) == 1
    assert [(row["conv_id"], row["conv_name"]) for row in ledger.pending()] == [(cid, "Asky")]


@pytest.mark.parametrize("problem", ["ambiguous-name", "unrelated-account", "group-chat"])
def test_recent_scan_does_not_infer_a_name_when_exact_owner_cannot_be_proved(client, problem):
    agent, store, ledger = client
    cid = CID
    if problem == "ambiguous-name":
        store.names["unrelated_contact"] = " asky "
    elif problem == "unrelated-account":
        store.account = "somebody_else"
    else:
        cid = f"R:{ACCOUNT}_{PEER}"
    store.recent_rows = [message(1, int(time.time()), cid=cid)]

    assert agent.scan(store, {"target": "Asky"}) == 0
    assert ledger.pending() == []


@pytest.mark.parametrize("change", ["ok", "other-message", "duplicate", "namesake", "other-tip", "wrong-clock",
                                    "outbound", "wrong-greeting", "later", "too-early", "no-tip",
                                    "session-only", "session-conflict"])
def test_same_minute_opening_requires_unique_contact_event_and_system_tip(client, monkeypatch, change):
    agent, store, _ = client
    start = int(time.mktime((*time.localtime()[:3], 18, 0, 6, 0, 0, -1)))
    monkeypatch.setattr(agent.time, "time", lambda: start + (45 if change == "too-early" else 3900))
    store.names = {PEER: "无极", "rival": "无极" if change == "namesake" else "另一位"}
    if change.startswith("session-"):
        store.names.pop(PEER)
        store.session_rows = [{"id": CID, "name": "无极"}]
        if change == "session-conflict":
            store.session_rows.append({"id": f"S:{ACCOUNT}_another", "name": "无极"})
    greeting = "我已经添加了你，现在我们可以开始聊天了。"
    store.add(message(1, start, text=greeting))
    store.add(message(2, start + 10, text="你好"))
    if change in ("duplicate", "other-message"):
        store.add(message(3, start + 22, cid=f"S:{ACCOUNT}_rival", sender="rival",
                          text=greeting if change == "duplicate" else "工资多少"))
    if change in ("later", "outbound"):
        store.add(message(3, start + 35, sender=ACCOUNT if change == "outbound" else PEER, text="其他消息"))
    pair = agent._opening_clock_pair(store, ACCOUNT, CID)
    if change in ("duplicate", "namesake", "outbound", "later", "too-early", "session-conflict"):
        assert pair is None
        return
    assert pair and pair[0] == "2"
    visible = f"18:00\n你已添加了无极，现在可以开始聊天了。\n{greeting}\n你好"
    if change == "other-tip":
        visible = visible.replace("无极", "无极限")
    if change == "wrong-clock":
        visible = visible.replace("18:00", "18:01")
    if change == "wrong-greeting":
        visible = visible.replace("我已经", "我早已")
    if change == "no-tip":
        visible = visible.replace("你已添加了无极，现在可以开始聊天了。\n", "")
    assert agent._visible_opening_pair(pair, visible) == (change in ("ok", "other-message", "session-only"))


@pytest.mark.parametrize("case", ["unique", "rival", "other-event", "stale", "missing-day", "wrong-day", "active"])
def test_namesake_yesterday_requires_exact_system_event_and_day(client, monkeypatch, case):
    agent, store, _ = client
    stamp = int(time.mktime((*time.localtime()[:3], 18, 0, 6, 0, 0, -1)))
    monkeypatch.setattr(agent.time, "time", lambda: stamp + 8 * 3600)
    other = f"S:{ACCOUNT}_rival"
    store.names = {PEER: "无极", "rival": "无极"}
    greeting = "我已经添加了你，现在我们可以开始聊天了。"
    store.add(message(1, stamp, text=greeting))
    store.add(message(2, stamp + 10, text="你好"))
    store.add(message(3, stamp - (6 if case == "stale" else 1), kind=1011,
                      cid=other if case == "rival" else CID))
    if case in ("other-event", "active"):
        store.add(message(4, stamp + 22, cid=other, sender="rival",
                          kind=1011 if case == "other-event" else 2, text="你好"))
    pair = agent._opening_clock_pair(store, ACCOUNT, CID)
    if case in ("rival", "other-event", "stale", "active"):
        assert pair is None
        return
    assert pair
    day = {"missing-day": "", "wrong-day": "前天"}.get(case, "昨天")
    text = f"{day} 18:00\n你已添加了无极，现在可以开始聊天了。\n{greeting}\n你好"
    assert agent._visible_opening_pair(pair, text) == (case == "unique")


@pytest.mark.parametrize("case", ["draft", "duplicate", "wrong-prefix", "no-draft", "title", "other-title",
                                  "with-wechat", "split-draft", "opening-draft", "duplicate-split",
                                  "posted", "posted-draft", "posted-twice", "posted-clock", "posted-unrelated-clock"])
def test_preview_only_navigates_one_matching_row(client, monkeypatch, case):
    agent, _, _ = client
    stamp = int(time.mktime((*time.localtime()[:3], 18, 0, 6, 0, 0, -1)))
    monkeypatch.setattr(agent.time, "time", lambda: stamp + 8 * 3600)
    screenshot = MagicMock()
    monkeypatch.setitem(sys.modules, "screenshot", screenshot)
    frame = bytearray(1600 * 1200 * 4)
    start = (280 * 1600 + 128 * 2) * 4
    frame[start:start+7] = b"preview"
    screenshot.grab.side_effect = [(800, 600, b""), (1600, 1200, frame)]
    monkeypatch.setattr(agent.win, "win32gui", MagicMock(), raising=False)
    agent.win.win32gui.GetForegroundWindow.return_value = 1
    monkeypatch.setattr(agent, "_chat_pane_left", lambda *_: 300)
    pair = ("2", stamp - 1200, stamp, "上条内容", "流水线还是", "1", "job")
    lines = [{"text": "[草稿]独立岗位…", "y": 280}]
    if case == "duplicate":
        lines.append({"text": "[草稿]独立岗位…", "y": 400})
    if case.endswith("title"):
        pair = ("2", stamp - 5, stamp, "已添加", "你好", "无极")
        lines = [{"text": "无极" if case == "title" else "其他", "y": 240}, {"text": "你好", "y": 280}]
    if case == "with-wechat":
        pair = ("2", stamp - 5, stamp, "已添加", "你好", "无极")
        lines = [{"text": "无极@微信", "y": 240}, {"text": "你好 昨天", "y": 280}]
    if case in ("split-draft", "duplicate-split"):
        lines = [{"text": "[草稿]", "x": 10, "y": 280}, {"text": "独立岗位，不…", "x": 74, "y": 282}]
        if case == "duplicate-split":
            lines.append({"text": "[草稿]独立岗位", "x": 10, "y": 414})
    monkeypatch.setattr(agent, "_read_recipient_ocr", lambda *a, **kw: agent.json.dumps({"lines": lines}))
    draft = {"wrong-prefix": "其他草稿", "no-draft": ""}.get(case, "独立岗位，可以参观")
    if case == "opening-draft":
        pair = ("2", stamp - 1200, stamp, "已添加", "你好")
        lines = [{"text": "[草稿][烟花]工厂直发…", "y": 280}]
        draft = "[烟花]工厂直发"
    if case.startswith("posted"):
        pair = ("2", stamp, stamp, "原始正文", "工厂直发", CID + ":2", "posted")
        lines = [{"text": "[烟花]工厂直发…", "y": 280}]
        if case == "posted-draft":
            lines[0]["text"] = "[草稿]" + lines[0]["text"]
        if case in ("posted-twice", "posted-clock", "posted-unrelated-clock"):
            lines.append({"text": "工厂直发…", "y": 406})
        if case.endswith("-clock"):
            monkeypatch.setattr(agent.time, "time", lambda: stamp + 5400)
            clock = 182 if case == "posted-clock" else 245
            replies = iter([{"lines": lines}, {"lines": [{"text": "18:00", "y": clock * 2}]}])
            monkeypatch.setattr(agent, "_read_recipient_ocr", lambda *a, **kw: agent.json.dumps(next(replies)))
    expected = (120, 140) if case in ("draft", "title", "with-wechat", "split-draft", "opening-draft", "posted") else None
    if case == "posted-clock":
        expected = (120, 203)
    assert agent._opening_pair_row(pair, 1, draft) == expected
    assert b"preview" in screenshot.encode_png.call_args_list[0].args[2]


@pytest.mark.parametrize("case", ["one-intersection", "same-clock-and-text", "clock-only", "draft",
                                  "inline", "inline-twins", "between-lines", "older-copy", "no-minute",
                                  "relative", "missing-colon", "same-minute-twins", "wrong-day"])
def test_posted_preview_intersects_duplicate_clocks_on_one_frame(client, monkeypatch, case):
    agent, _, _ = client
    stamp = int(time.mktime((*time.localtime()[:3], 18, 33, 8, 0, 0, -1)))
    monkeypatch.setattr(agent.time, "time", lambda: stamp + 7200)
    screenshot = MagicMock()
    monkeypatch.setitem(sys.modules, "screenshot", screenshot)
    screenshot.grab.side_effect = [(800, 600, b""), (1600, 1200, bytes(1600 * 1200 * 4))]
    monkeypatch.setattr(agent.win, "win32gui", MagicMock(), raising=False)
    agent.win.win32gui.GetForegroundWindow.return_value = 1
    monkeypatch.setattr(agent, "_chat_pane_left", lambda *_: 300)
    previews = [{"text": "开通了联系人", "y": 280}, {"text": "[烟花]工厂直发", "y": 406},
                {"text": "工厂直发工资", "y": 532}]
    clocks = [{"text": "18:33", "y": 238}, {"text": "18:33", "y": 364}, {"text": "18:01", "y": 490}]
    if case.startswith("inline"):
        for label in clocks:
            label["y"] += 46
    if case == "between-lines":
        clocks[1]["y"] = 390
    if case in ("same-clock-and-text", "inline-twins"):
        previews[0]["text"] = "工厂直发"
    if case == "clock-only":
        clocks[1]["text"] = "18:32"
    if case == "draft":
        previews[1]["text"] = "[草稿]工厂直发"
        previews[0]["text"] = "工厂直发"
        clocks[0]["text"] = "18:32"
    timed = case in ("older-copy", "no-minute", "relative", "missing-colon", "same-minute-twins", "wrong-day")
    if timed:
        previews = [previews[1]]
        if case == "same-minute-twins":
            previews.append({"text": "工厂直发", "y": 280})
        if case == "wrong-day":
            monkeypatch.setattr(agent.time, "time", lambda: stamp + 36000)
        clocks[1]["text"] = {"no-minute": "18:32", "relative": "刚刚", "missing-colon": "1833"}.get(case, "18:33")
    replies = iter([{"lines": previews}, {"lines": clocks}])
    monkeypatch.setattr(agent, "_read_recipient_ocr", lambda *a, **kw: agent.json.dumps(next(replies)))
    pair = ("2", stamp, stamp, "原始正文", "工厂直发", CID + ":2", "posted")
    if timed:
        pair = (*pair[:-1], "timed-posted")
    expected = (120, 203) if case in ("one-intersection", "inline", "older-copy") else None
    assert agent._opening_pair_row(pair, 1) == expected
    assert screenshot.grab.call_count == (1 if case == "wrong-day" else 2)


@pytest.mark.parametrize("case", ["aligned", "other", "moved", "duplicate", "draft", "lost-foreground"])
def test_named_greeting_requires_exact_same_frame_line_on_second_read(client, monkeypatch, case):
    agent, _, _ = client
    stamp = int(time.time()) - 84000
    screenshot = MagicMock()
    monkeypatch.setitem(sys.modules, "screenshot", screenshot)
    screenshot.grab.return_value = (800, 600, bytes(800 * 600 * 4))
    screenshot.encode_png.side_effect = lambda w, h, pixels: pixels
    monkeypatch.setattr(agent.win, "win32gui", MagicMock(), raising=False)
    agent.win.win32gui.GetForegroundWindow.return_value = 1
    monkeypatch.setattr(agent, "_chat_pane_left", lambda *_: 300)
    marker = {280: set(range(12))} if case == "draft" else {}
    monkeypatch.setattr(agent, "_preview_column", lambda data, *_a, **_kw: (data, marker))
    reads = []

    def recognize(images, *args, **kwargs):
        reads.append(images[0])
        labels = [{"text": "无极", "y": 240}, {"text": "亻 总 壬", "y": 280}]
        if len(reads) > 1:
            assert reads[0] != images[0]
            if case == "lost-foreground":
                agent.win.win32gui.GetForegroundWindow.return_value = 2
            top = 374 if case == "moved" else 242
            labels = [{"text": "他人" if case == "other" else "无极", "y": top},
                      {"text": "你好", "y": top + 40}]
            if case == "duplicate":
                labels.extend([{"text": "无极", "y": 400}, {"text": "你好", "y": 440}])
        return agent.json.dumps({"lines": labels})

    monkeypatch.setattr(agent, "_read_recipient_ocr", recognize)
    pair = ("2", stamp - 4, stamp, "已添加", "你好", "无极")
    assert agent._opening_pair_row(pair, 1) == ((120, 140) if case == "aligned" else None)
    screenshot.grab.assert_called_once()


@pytest.mark.parametrize("case", ["opening", "emoji", "garbled", "reply", "duplicate", "badge", "different",
                                  "title", "same-name"])
def test_colored_labels_do_not_identify_a_chat(client, monkeypatch, case):
    agent, _, _ = client
    stamp = int(time.time()) - 86400
    frame = bytearray(b"\xf7\xf3\xf0\x00" * (1600 * 1200))
    def paint(x, y, length, color):
        for row in range(y, y+18):
            start = (row * 1600 + x) * 4
            frame[start:start+length*4] = color * length
    for y in (280, 406):
        paint(256, y, 12 if case == "badge" else 60, b"\x60\x60\xde\x00")
        paint(322, y, 76, b"\x99\x99\x99\x00")
    paint(312, 500, 68, b"\x50\xaa\x42\x00")
    screenshot = MagicMock()
    monkeypatch.setitem(sys.modules, "screenshot", screenshot)
    screenshot.grab.side_effect = [(800, 600, b""), (1600, 1200, frame)]
    screenshot.encode_png.side_effect = lambda w, h, data: data
    monkeypatch.setattr(agent.win, "win32gui", MagicMock(), raising=False)
    agent.win.win32gui.GetForegroundWindow.return_value = 1
    monkeypatch.setattr(agent, "_chat_pane_left", lambda *_: 300)
    def recognize(images, *a, **kw):
        width = 288
        image = images[0]
        marker = (280 * width + 16) * 4
        if image[marker] != 255:
            return agent.json.dumps({"lines": [{"text": "[亘楦]独育岗0", "y": 406}]})
        assert image[(280 * width + 82) * 4] < 90
        lines = [{"text": "独立岗位" if case == "duplicate" else "[烟花]工厂直发", "x": 82, "y": 280},
                 {"text": "独立岗位，不…", "x": 82, "y": 406},
                 {"text": "无极", "x": 16, "y": 500}, {"text": "你好", "x": 16, "y": 540}]
        if case == "garbled":
            lines[0]["text"] = "。诩工厂"
        if case == "emoji":
            lines[0]["text"] = "[烟诩工厂直发"
        if case == "same-name":
            lines.extend([{"text": "无极", "x": 16, "y": 620}, {"text": "你好", "x": 16, "y": 660}])
        return agent.json.dumps({"lines": lines})
    monkeypatch.setattr(agent, "_read_recipient_ocr", recognize)
    pair = ("2", stamp-1200, stamp, "前一条", "流水线还是", "1", "job")
    draft = "其他岗位" if case == "different" else "独立岗位，可以先看"
    if case in ("opening", "garbled", "emoji"):
        pair = ("2", stamp-1200, stamp, "已添加", "你好")
        draft = "[烟花]工厂直发"
    if case in ("title", "same-name"):
        pair = ("2", stamp-3, stamp, "已添加", "你好", "无极")
        draft = ""
    expected = {"reply": (120, 203), "opening": (120, 140), "emoji": (120, 140), "title": (120, 270)}
    assert agent._opening_pair_row(pair, 1, draft) == expected.get(case)


def test_preview_preserves_subpixel_text_and_clears_entire_marker(client):
    agent, _, _ = client
    neutral = b"\xf7\xf3\xf0\0"
    # Real gray ClearType stems can have a red fringe. True draft labels
    # are saturated across an entire word, including gaps between strokes.
    edge = b"\xa3\xa0\xbd\0"
    red = b"\x4e\x5a\xfc\0"
    raw = neutral * 18 + (red * 7 + edge * 3) * 6 + red * 2 + neutral * 2 + edge * 20
    cleaned, rows = agent._preview_column(raw, 102, name="")
    assert min(cleaned[18*4:80*4:4]) == 255
    assert max(cleaned[82*4::4]) < 90
    assert max(rows[0]) == 79
    _, rows = agent._preview_column(edge * 102, 102, name="")
    assert rows == {}


def test_job_bubble_excludes_map_and_only_reads_final_incoming_line(client, monkeypatch):
    agent, _, _ = client
    screenshot = MagicMock()
    monkeypatch.setitem(sys.modules, "screenshot", screenshot)
    screenshot.encode_png.side_effect = lambda w, h, data: data
    width, height = 840, 300
    rows = [bytearray(b"\0" + b"\xf5\xf7\xfa" * width) for _ in range(height)]
    def draw(x, y, length, shade):
        for row in rows[y:y+22]:
            row[1+x*3:1+(x+length)*3] = bytes([shade]) * length * 3
    draw(270, 104, 530, 85)
    draw(20, 234, 540, 32)
    rows[240][1+20*3:1+21*3] = b"\x10\x20\x48"
    monkeypatch.setattr(agent, "_transcript_rgb", lambda _: (b"".join(rows), width, height))
    def recognize(images, *a, **kw):
        assert b"\x55\x55\x55" not in images[0]
        assert b"\x20\x20\x20" in images[0]
        assert b"\x48\x48\x48" in images[0]
        return "收到原文"
    monkeypatch.setattr(agent, "_read_recipient_ocr", recognize)
    assert agent._last_incoming_line(b"immutable") == "收到原文"
    draw(580, 276, 200, 32)
    assert not agent._last_incoming_line(b"immutable")


@pytest.mark.parametrize("change", ["ok", "already-read", "duplicate-minute", "outbound", "wrong-order", "wrong-time"])
def test_new_contact_clock_pair_requires_two_ordered_inbounds(client, monkeypatch, change):
    agent, store, ledger = client
    day = time.localtime()
    first = int(time.mktime((*day[:3], 10, 7, 5, 0, 0, -1)))
    last = first + 3131
    monkeypatch.setattr(agent.time, "time", lambda: last + 3800)
    store.add(message(1, first, text="我已经添加了你，现在我们可以开始聊天了。"))
    row = message(2, last, text="你好")
    row["conv_name"] = "."
    store.add(row)
    if change == "duplicate-minute":
        store.add(message(3, last + 8, cid=f"S:{ACCOUNT}_rival", sender="rival", text="你好"))
    if change == "outbound":
        store.add(message(4, last + 15, sender=ACCOUNT, text="岗位介绍"))
    pair = agent._opening_clock_pair(store, ACCOUNT, CID)
    if change in ("duplicate-minute", "outbound"):
        assert pair is None
        return
    visible = "10:07\n我已经添加了你，现在我们可以开始聊天了。\n10:59\n你好"
    if change == "wrong-order":
        visible = "10:07\n你好\n10:59\n我已经添加了你，现在我们可以开始聊天了。"
    if change == "wrong-time":
        visible = visible.replace("10:59", "10:58")
    assert agent._visible_opening_pair(pair, visible) == (change in ("ok", "already-read"))
    ledger.queue_context(ACCOUNT, "test")
    assert ledger.record_incoming(row)
    assert ledger.mark_recipient_blocked("2", CID, agent._AMBIGUOUS_RECIPIENT)
    monkeypatch.setattr(agent.recipient_locator, "unread_targets", lambda *_: set() if change == "already-read" else {CID})
    monkeypatch.setattr(agent, "_opening_account_matches", lambda *_: True)
    monkeypatch.setattr(agent, "wal_signature", lambda *_: "stable")
    monkeypatch.setattr(agent.remote_cfg, "takeover_sessions", set)
    monkeypatch.setattr(agent.remote_cfg, "abandoned_sessions", set)
    assert agent._restore_history_search(store, CFG, ACCOUNT, first - 1)
    assert ledger.mark_recipient_blocked("2", CID, agent._AMBIGUOUS_RECIPIENT)
    assert not agent._restore_history_search(store, CFG, ACCOUNT, first - 1)


@pytest.mark.parametrize("change", ["match", "wrong-day", "wrong-minute", "different-inbound", "wrong-side",
                                    "extra-line", "incomplete", "undated", "two-days-old"])
def test_dated_reread_requires_complete_exchange_from_same_frame(client, monkeypatch, change):
    agent, _, _ = client
    start = int(time.mktime((*time.localtime()[:3], 10, 7, 5, 0, 0, -1)))
    monkeypatch.setattr(agent.time, "time", lambda: start + (48 if change == "two-days-old" else 32) * 3600)
    greeting = "我已经添加了你，现在我们可以开始聊天了。"
    pair = ("2", start, start + 3131, greeting, "你好")
    original = f"头」10℃7\n{greeting}\n头」10：59\n亻自"
    if change == "wrong-day":
        original = original.replace("头」", "前天")
    if change == "wrong-minute":
        original = original.replace("10：59", "10：58")
    if change == "different-inbound":
        original = original.replace("亻自", "您好")
    width, height = 600, 360
    stride = 3 * width + 1
    pixels = bytearray(b"\xff" * (stride * height))
    spans = [(245, 355), (22, 430), (245, 355), (500, 550) if change == "wrong-side" else (22, 72)]
    if change == "extra-line":
        spans.append((22, 100))
    for i, (left, right) in enumerate(spans):
        for y in range(25 + i * 64, 45 + i * 64):
            offset = y * stride + 1
            pixels[offset + left * 3:offset + right * 3] = bytes(3 * (right - left))
    monkeypatch.setattr(agent, "_transcript_rgb", lambda frame: (pixels, width, height) if frame == b"one" else None)
    screenshot = MagicMock()
    monkeypatch.setitem(sys.modules, "screenshot", screenshot)
    second = f"昨天 10:07\n{greeting}\n昨天 10:59\n你好"
    if change == "incomplete":
        second = second.rsplit("\n", 1)[0]
    if change == "undated":
        second = second.replace("昨天", "")
    monkeypatch.setattr(agent, "_read_recipient_ocr", lambda *_: second)
    assert not agent._visible_opening_pair(pair, original)
    reread = agent._dated_transcript(b"one", pair, original)
    assert agent._visible_opening_pair(pair, reread) == (change == "match")


@pytest.mark.parametrize("change", ["aligned", "cut", "misaligned", "other-name", "other-time", "other-day",
                                    "reply-conflict", "missing-reply", "wrong-reread"])
def test_same_minute_reread_keeps_both_left_bubbles_and_dated_tip(client, monkeypatch, change):
    agent, _, _ = client
    stamp = int(time.mktime((*time.localtime()[:3], 18, 0, 6, 0, 0, -1)))
    monkeypatch.setattr(agent.time, "time", lambda: stamp + 26 * 3600)
    greeting = "我已经添加了你，现在我们可以开始聊天了。"
    pair = ("2", stamp, stamp + 10, greeting, "你好", "无极")
    tip = "你已添加了无极，现在可以开始聊天了。"
    first = f"头」18℃0\n{tip}\n{greeting}\n亻自"
    second = f"昨天 18:00\n{tip}\n{greeting}\n你好"
    if change == "other-name":
        first = first.replace("无极", "无极限")
    if change == "other-time":
        first = first.replace("头」18℃0", "昨天18:01")
    if change == "other-day":
        first = first.replace("头」", "前天")
    if change == "reply-conflict":
        first = first.replace("亻自", "您好")
    if change == "missing-reply":
        second = second.rsplit("\n", 1)[0]
    if change == "wrong-reread":
        second = second.replace("无极", "另一人")
    width, height = 850, 320
    stride = width * 3 + 1
    pixels = bytearray(b"\xff" * (height * stride))
    left = 0 if change == "cut" else 3
    spans = [(370, 480), (226, 608), (20 if change == "misaligned" else left, 509), (left, 57)]
    for index, (x, end) in enumerate(spans):
        for y in range(18 + index * 72, 40 + index * 72):
            offset = y * stride + 1
            pixels[offset + x * 3:offset + end * 3] = bytes(3 * (end - x))
    monkeypatch.setattr(agent, "_transcript_rgb", lambda _: (pixels, width, height))
    monkeypatch.setitem(sys.modules, "screenshot", MagicMock())
    monkeypatch.setattr(agent, "_read_recipient_ocr", lambda *_: second)
    reread = agent._dated_transcript(b"one", pair, first)
    assert agent._visible_opening_pair(pair, reread) == (change == "aligned")


@pytest.mark.parametrize("legacy", [None, "未读已变化，原私聊两个时间和来信均可复核",
                                    "按原会话两条来信复核独立时间行和正文", "按原会话独立核对同一帧内两条来信和两个时间",
                                    "按原始消息与日期校验，固定已核准的聊天范围复核草稿",
                                    "按原会话逐行核对日期、来信及已选聊天范围"])
def test_read_after_failed_unread_navigation_needs_visible_pair_once(client, monkeypatch, tmp_path, legacy):
    agent, store, ledger = client
    start = int(time.mktime((*time.localtime()[:3], 10, 7, 5, 0, 0, -1)))
    same_minute = legacy == "按原会话逐行核对日期、来信及已选聊天范围"
    if same_minute:
        store.names = {PEER: "无极", "rival": "无极"}
        store.add(message(0, start - 1, kind=1011, text="系统提示"))
    row = message(2, start + (10 if same_minute else 3131), text="你好")
    row["conv_name"] = CID
    store.add(message(1, start, text="我已经添加了你，现在我们可以开始聊天了。"))
    store.add(row)
    ledger.queue_context(ACCOUNT, "before")
    assert ledger.record_incoming(row)
    monkeypatch.setattr(agent.time, "time", lambda: start + 7500)
    monkeypatch.setattr(agent, "_opening_account_matches", lambda *_: True)
    monkeypatch.setattr(agent, "wal_signature", lambda *_: "stable")
    monkeypatch.setattr(agent.remote_cfg, "takeover_sessions", set)
    monkeypatch.setattr(agent.remote_cfg, "abandoned_sessions", set)
    monkeypatch.setattr(agent.recipient_locator, "unread_targets", lambda *_: {CID})
    assert ledger.mark_recipient_blocked("2", CID, agent._AMBIGUOUS_RECIPIENT)
    assert agent._restore_history_search(store, CFG, ACCOUNT, start - 1)
    assert ledger.mark_recipient_blocked("2", CID, agent._AMBIGUOUS_RECIPIENT)
    monkeypatch.setattr(agent.recipient_locator, "unread_targets", lambda *_: set())
    monkeypatch.setattr(agent.recipient_locator, "cursor_snapshot", lambda *_: {CID: (1, 3, 0)})
    monkeypatch.setattr(agent, "_recipient_search_field", lambda: (1, b"search"))
    monkeypatch.setattr(agent, "_opening_pair_row", lambda *_: None)
    monkeypatch.setattr(agent.time, "time", lambda: start + 8100)
    assert not agent._restore_history_search(store, CFG, ACCOUNT, start - 1)
    monkeypatch.setattr(agent, "_opening_pair_row", lambda *_: (134, 330))
    monkeypatch.setattr(agent.time, "monotonic", lambda: start + 8200)
    assert agent._restore_history_search(store, CFG, ACCOUNT, start - 1)
    if legacy:
        assert ledger.mark_recipient_blocked("2", CID, agent._STUCK_SEARCH)
        with ledger._welcome_conn() as db:
            db.execute("""UPDATE reply_recoveries SET reason=?
                          WHERE id=(SELECT max(id) FROM reply_recoveries)""", (legacy,))
        if same_minute:
            assert not agent._restore_history_search(store, CFG, ACCOUNT, start - 1)
        elapsed = 32 * 3600 if same_minute or legacy.startswith("按原始消息") else 8400
        monkeypatch.setattr(agent.time, "time", lambda: start + elapsed)
        monkeypatch.setattr(agent.time, "monotonic", lambda: start + 8400)
        assert agent._restore_history_search(store, CFG, ACCOUNT, start + elapsed - 86400)
    assert ledger.mark_recipient_blocked("2", CID, agent._STUCK_SEARCH if same_minute else agent._AMBIGUOUS_RECIPIENT)
    restarted = load_reply_store(tmp_path / "reply.db")
    restarted.queue_context(ACCOUNT, "after")
    monkeypatch.setattr(agent, "rlog", restarted)
    if same_minute:
        monkeypatch.setattr(agent.time, "time", lambda: start + 33 * 3600)
    monkeypatch.setattr(agent.time, "monotonic", lambda: start + 9000)
    assert not agent._restore_history_search(store, CFG, ACCOUNT, start - 1)


@pytest.mark.parametrize("case", ["mirror", "unlinked", "shared", "different-name", "real-peer", "group", "second-chat"])
def test_mirrored_contact_still_checks_for_independent_namesakes(client, case):
    agent, store, _ = client
    name = "🦄Example_C🦄"
    store.names = {PEER: name, "mirror": name}
    with closing(store._conn("user.db")) as db, db:
        db.execute("CREATE TABLE user_table(id,name,unionid)")
        db.execute("CREATE TABLE wechat_contactV1(wxid,name)")
        db.execute("INSERT INTO user_table VALUES (?,?,?)", (PEER, name, "" if case == "unlinked" else "mirror"))
        db.execute("INSERT INTO wechat_contactV1 VALUES (?,?)", ("mirror", "Other" if case == "different-name" else name))
        if case == "shared":
            db.execute("INSERT INTO user_table VALUES ('someone','Other','mirror')")
        if case == "real-peer":
            db.execute("INSERT INTO user_table VALUES ('mirror','Other','')")
    if case == "group":
        store.session_rows.append({"id": "R:other", "name": "Example 招聘"})
    if case == "second-chat":
        store.names["another"] = name
    assert agent._search_needs_cursor(store, ACCOUNT, PEER, "Example") == (case != "mirror")


@pytest.mark.parametrize("change", ["ok", "same-name", "same-minute", "same-answer", "answered", "wrong-window",
                                    "wrong-time", "wrong-prompt", "new-message", "switched", "restarted",
                                    "caret", "same-query", "stuck-again", "wrapped", "empty-read",
                                    "after-reply", "wrong-reply", "different-header", "unstable-wide-title",
                                    "initial-heading-veto"])
def test_read_age_and_city_after_welcome(client, monkeypatch, tmp_path, change):
    agent, store, ledger = client
    start = int(time.mktime((*time.localtime()[:3], 15, 9, 32, 0, 0, -1)))
    monkeypatch.setattr(agent.time, "time", lambda: start + 900)
    store.names = {PEER: "🦄Example_C🦄", "wxmirror": "🦄Example_C🦄"}
    with closing(store._conn("user.db")) as db, db:
        db.execute("CREATE TABLE user_table(id,name,unionid)")
        db.execute("CREATE TABLE wechat_contactV1(wxid,name)")
        db.execute("INSERT INTO user_table VALUES (?,?,'wxmirror')", (PEER, store.names[PEER]))
        db.execute("INSERT INTO wechat_contactV1 VALUES ('wxmirror',?)", (store.names[PEER],))
    ledger.queue_context(ACCOUNT, "before")
    greeting = "我已经添加了你，现在我们可以开始聊天了。"
    question = "你好啊，你目前在哪个区 ，多大年龄呢"
    store.add(message(1, start, text=greeting))
    store.add(message(2, start + 2, sender=ACCOUNT, text=question))
    store.add(message(3, start + 27, kind=1011, text="撤回提示"))
    row = {**message(4, start + 33, text="20 中山"), "conv_name": store.names[PEER]}
    store.add(row)
    assert ledger.record_incoming(row)
    assert ledger.begin_reply_attempt("4", CID, "开场")
    hold = agent._RECIPIENT_BLOCKED if change == "initial-heading-veto" else agent._AMBIGUOUS_RECIPIENT
    assert ledger.mark_recipient_blocked("4", CID, hold, reserved_unsent=True)
    if change == "same-name":
        store.names["other"] = "Example_C"
    if change in ("same-minute", "same-answer"):
        store.add(message(5, start if change == "same-minute" else start - 600,
                          cid="S:self_account_other", sender="other",
                          text="22 广州" if change == "same-minute" else "20中山"))
    if change == "answered":
        store.add(message(6, start + 60, sender=ACCOUNT, text="已答复"))
    monkeypatch.setattr(agent, "_recipient_binding_enabled", True)
    monkeypatch.setattr(agent, "_opening_account_matches", lambda *_: store.account == ACCOUNT)
    monkeypatch.setattr(agent, "wal_signature", lambda *_: "stable")
    monkeypatch.setattr(agent.remote_cfg, "recipient_binding_account_active", lambda *_: True)
    monkeypatch.setattr(agent.remote_cfg, "recipient_bindings", lambda *_: {})
    monkeypatch.setattr(agent.remote_cfg, "takeover_sessions", set)
    monkeypatch.setattr(agent.remote_cfg, "abandoned_sessions", set)
    monkeypatch.setattr(agent.recipient_locator, "cursor_snapshot", lambda *_: {CID: (1, 4, 0)})
    agent._recover_missing_direct_names(store, CFG, ACCOUNT)
    if change in ("same-name", "same-minute", "same-answer", "answered"):
        assert not ledger.pending()
        return
    assert ledger.pending()[0]["last_step"] == "catchup-queued"
    assert ledger.begin_reply_attempt("4", CID, "开场")
    if change in ("caret", "same-query", "stuck-again"):
        assert ledger.mark_recipient_blocked("4", CID, agent._STUCK_SEARCH, reserved_unsent=True)
        agent._recover_missing_direct_names(store, CFG, ACCOUNT)
        assert ledger.begin_reply_attempt("4", CID, "开场")
        if change == "stuck-again":
            assert ledger.mark_recipient_blocked("4", CID, agent._STUCK_SEARCH, reserved_unsent=True)
            monkeypatch.setattr(agent, "_chat_header_frame", lambda: None)
            agent._recover_missing_direct_names(store, CFG, ACCOUNT)
            assert not ledger.pending()
            monkeypatch.setattr(agent, "_chat_header_frame", lambda: (1, "stable"))
            monkeypatch.setattr(agent, "_chat_transcript", lambda *_: ("region", b"chat"))
            monkeypatch.setattr(agent, "_read_recipient_ocr", lambda images, lang:
                                "15:09" if lang == "en-US" else greeting + "\n你好啊，你目前在哪个区，多大年齡\n20中山")
            agent._recover_missing_direct_names(store, CFG, ACCOUNT)
            assert ledger.begin_reply_attempt("4", CID, "开场")
            assert ledger.mark_recipient_blocked("4", CID, agent._STUCK_SEARCH, reserved_unsent=True)
            agent._recover_missing_direct_names(store, CFG, ACCOUNT)
            assert not ledger.pending()
            return
    if change == "restarted":
        assert ledger.mark_recipient_blocked("4", CID, agent._AMBIGUOUS_RECIPIENT, reserved_unsent=True)
        restarted = load_reply_store(tmp_path / "reply.db")
        restarted.queue_context(ACCOUNT, "after")
        monkeypatch.setattr(agent, "rlog", restarted)
        agent._recover_missing_direct_names(store, CFG, ACCOUNT)
        assert not restarted.pending()
        return
    monkeypatch.setattr(agent, "_foreground_sample", lambda: {"window_class": "WeWorkWindow", "foreground_pid": 5})
    before = b"term" if change == "same-query" else b"pre"
    after = b"caret" if change == "caret" else b"term"
    monkeypatch.setattr(agent, "_recipient_search_field", MagicMock(side_effect=[
        (1, before), (1, b"term"), (1, after), None]))
    monkeypatch.setattr(agent, "_chat_header_frame", lambda: (1, "stable"))
    monkeypatch.setattr(agent, "_recipient_heading", lambda: object() if change == "unstable-wide-title" else None)
    monkeypatch.setattr(agent, "_chat_transcript", lambda *_: ("region", b"chat"))
    monkeypatch.setattr(agent, "_outbound_snapshot", MagicMock(side_effect=[{}, {"7": "岗位介绍"}]))
    visible = greeting + "\n" + question + "\n撤回了一条消息\n20中山"
    confirmed = None
    if change in ("after-reply", "wrong-reply"):
        body = "20岁可以的，周一到周六上午到集合点面试。你打算哪天过来？"
        store.add(message(6, start + 110, sender=ACCOUNT, text=body))
        confirmed = ("6", start + 110, body)
        visible += "\n15:11\n" + (body if change == "after-reply" else "其他回答")
    if change == "wrong-window":
        visible = visible.replace("20中山", "21中山")
    if change == "wrong-prompt":
        visible = visible.replace("哪个区", "哪个市")
    if change == "wrapped":
        visible = visible.replace("年龄呢", "年齡")

    reads = []

    def recognize(images, lang):
        if lang == "en-US":
            return "15:19" if change == "wrong-time" else "15:09"
        reads.append(lang)
        if change == "empty-read" and len(reads) == 1:
            return ""
        return visible

    monkeypatch.setattr(agent, "_read_recipient_ocr", recognize)
    monkeypatch.setattr(agent.win, "tap", MagicMock(), raising=False)
    monkeypatch.setattr(agent.win, "hotkey", MagicMock(), raising=False)

    def sender(_store, term, body, *, expect_id, verify_db, log):
        assert term == "Example" and expect_id == CID
        log("步骤0 前台就位")
        agent.win.hotkey("ctrl", "v")
        agent.win.tap("enter")
        log("步骤1 已回车进入会话")
        agent.win.hotkey("ctrl", "v")
        log("步骤3 输入框校验通过")
        if change == "new-message":
            store.add(message(8, start + 80, sender=ACCOUNT, text="人工已回复"))
        if change == "switched":
            store.account = "other"
        if change == "different-header":
            monkeypatch.setattr(agent, "_chat_header_frame", lambda: (1, "changed"))
        agent.win.tap("enter")
        return {"ok": True, "conversation_id": CID}

    agent.core_send.send.side_effect = sender
    result = agent._send_text(store, store.names[PEER], CID, "岗位介绍", route="opening",
                              recovery_dispatch=True, message_id="4", log_fn=MagicMock(), evidence={},
                              confirmed_reply=confirmed)
    success = change in ("ok", "caret", "same-query", "wrapped", "empty-read", "after-reply",
                         "unstable-wide-title", "initial-heading-veto")
    assert (result[0] == "sent") == success
    assert agent.win.tap.call_count == (2 if success else 1)


def test_unread_scan_resolves_name_when_session_row_has_no_name(client):
    agent, store, ledger = client
    stamp = int(time.time())
    store.add(message(1, stamp))
    store.add(message(2, stamp, kind=1011, text=""))
    with closing(store._conn("session.db")) as conn, conn:
        conn.execute("INSERT INTO unread_conversation_table VALUES (?,100,200,2)", (CID,))

    assert agent.scan_unread(store, {"target": "Asky"}) == 1
    assert [(row["message_id"], row["conv_name"]) for row in ledger.pending()] == [("1", "Asky")]


def test_recovery_requeues_only_latest_same_second_text_and_keeps_first_opening_eligible(client):
    agent, store, ledger = client
    stamp = int(time.time()) - 5
    old, latest = message(1, stamp), message(2, stamp)
    for row in (old, latest):
        store.add(row)
        skip_for_missing_name(ledger, row)
    store.add(message(3, stamp, kind=1011, text=""))

    agent._recover_missing_direct_names(store, CFG, ACCOUNT)
    assert [(row["message_id"], row["conv_name"], row["last_step"]) for row in ledger.pending()] == [
        ("2", "Asky", "name-recovery-queued"),
    ]
    agent._recover_missing_direct_names(store, CFG, ACCOUNT)
    assert [row["message_id"] for row in ledger.pending()] == ["2"]



@pytest.mark.parametrize("late_outbound", [False, True])
def test_drain_sends_configured_first_opening_once_after_safe_name_recovery(client, monkeypatch, tmp_path, late_outbound):
    agent, store, ledger = client
    stamp = int(time.time()) - 5
    inbound = message(1, stamp)
    store.add(inbound)
    skip_for_missing_name(ledger, inbound)
    store.add(message(2, stamp, kind=1011, text=""))

    brain = MagicMock(reply_provider="agent")
    brain.flow.return_value = {"nodes": []}
    brain.opening.return_value = {
        "ok": True,
        "items": [{"seq": 1, "kind": "text", "content": "岗位介绍", "delay_ms": 0}],
    }
    if late_outbound:
        def load_opening():
            store.add(message(3, stamp + 1, sender=ACCOUNT))
            return brain.opening.return_value
        brain.opening.side_effect = load_opening
    send = MagicMock(return_value=("sent", "confirmed", "3"))
    monkeypatch.setattr(agent, "_brain", brain)
    monkeypatch.setattr(agent, "_guard_recipient", True)
    monkeypatch.setattr(agent, "_send_text", send)
    monkeypatch.setattr(agent, "_flow_state", agent.flow_state_mod.FlowState(tmp_path / "flow.db"))
    monkeypatch.setattr(agent, "GREET_STATE", tmp_path / ".greeted.json")
    monkeypatch.setattr(agent.remote_cfg, "takeover_sessions", set)
    monkeypatch.setattr(agent.remote_cfg, "abandoned_sessions", set)
    cfg = {**CFG, "cooldown": 0}

    agent.drain(store, cfg)
    agent.drain(store, cfg)

    if late_outbound:
        send.assert_not_called()
        assert ledger.recent()[0]["status"] == "held"
        return

    assert [(call.args[1:], call.kwargs["route"]) for call in send.call_args_list] == [
        (("Asky", CID, "岗位介绍"), "opening"),
    ]
    brain.log_receipt.assert_called_once_with(CID, 1, "text", "sent")
    assert CID in agent._load_greeted()
    assert ledger.recent()[0]["error"] == "开场已播完，等客户下一条"
    assert ledger.pending() == []
    brain.chat.assert_not_called()


@pytest.mark.parametrize(
    "guard",
    ["outbound", "newer-inbound", "symbol-only",
     "stale", "wrong-account", "attempted", "outside-scope"],
)
def test_recovery_leaves_unsafe_or_out_of_scope_skips_untouched(client, guard):
    agent, store, ledger = client
    stamp = int(time.time()) - (7200 if guard == "stale" else 5)
    row = message(1, stamp)
    store.add(row)
    skip_for_missing_name(ledger, row)
    cfg = dict(CFG)
    if guard == "outbound":
        store.add(message(2, stamp, sender=ACCOUNT))
    elif guard == "newer-inbound":
        store.add(message(2, stamp))
    elif guard == "symbol-only":
        store.names[PEER] = ":  )"
    elif guard == "wrong-account":
        store.account = "somebody_else"
    elif guard == "attempted":
        with closing(ledger._conn()) as conn, conn:
            conn.execute("UPDATE reply_log SET attempts=1")
    elif guard == "outside-scope":
        cfg["target"] = "different contact"

    agent._recover_missing_direct_names(store, cfg, store.account)
    assert ledger.pending() == []
    assert ledger.recent()[0]["error"] == LEGACY_SKIP


@pytest.mark.parametrize("rival", ["duplicate-name", "group-substring"])
def test_recovery_requeues_names_shared_or_substring_of_others(client, rival):
    # 2026-12-15：同名、互为子串不再判冲突，缺失名称的会话正常排队恢复
    agent, store, ledger = client
    stamp = int(time.time()) - 5
    row = message(1, stamp)
    store.add(row)
    skip_for_missing_name(ledger, row)
    if rival == "duplicate-name":
        store.names["unrelated_contact"] = "Asky"
    else:
        store.session_rows.append({"id": "R:team", "name": "Asky招聘"})

    agent._recover_missing_direct_names(store, CFG, store.account)
    assert [(r["message_id"], r["last_step"]) for r in ledger.pending()] == [("1", "name-recovery-queued")]


@pytest.mark.parametrize("kind", ["card", "answer"])
@pytest.mark.parametrize("case", ["ok", "wrong-account", "different", "other-chat", "later", "older", "duplicate"])
def test_attachment_recovery_needs_unique_local_exchange(client, kind, case):
    from hashlib import sha256
    agent, store, _ = client
    stamp = int(time.time()) - 42 * 3600
    card = kind == "card"
    text = ("面试时间3号中午12点半带上身份证，不要穿短裤拖鞋，到厂门口给我发个信息"
            if card else "做到一月底，行不行。")
    store.add(message(2, stamp, sender=ACCOUNT if card else PEER, text=text))
    if card:
        store.add(message(3, stamp+9, text="好的"))
    if case == "other-chat":
        store.add(message(4, stamp+11, sender="other", cid=f"S:{ACCOUNT}_other", text=text))
    if case == "later":
        store.add(message(5, stamp+20, text="不用了"))
    expected = text + "啊" if case == "different" else text
    proof = {"event": "2", "last": "3" if card else "2", "stamp": stamp - int(case == "older") * 300,
             "digest": sha256(expected.encode()).hexdigest(), "direction": "outbound" if card else "inbound"}
    anchor = agent._attachment_recovery_anchor(store, "other" if case == "wrong-account" else ACCOUNT, CID, proof)
    if case not in ("ok", "duplicate"):
        assert not anchor
        return
    assert anchor and anchor[0] == "2" and 6 <= len(anchor[1]) <= 18
    visible = text.replace("，", ",") + ("\n好的" if card else "")
    if case == "duplicate":
        assert not agent._visible_recovery_exchange(anchor, visible + "\n" + visible)
    else:
        assert agent._visible_recovery_exchange(anchor, visible)
        assert not agent._visible_recovery_exchange(anchor, visible.replace("厂", "店").replace("行", "能"))
        if card:
            assert not agent._visible_recovery_exchange(anchor, text + "\n不去")


@pytest.mark.parametrize("case", ["ready", "changed", "wrong-bubble"])
def test_recovery_card_uses_existing_history_navigation(client, monkeypatch, case):
    from hashlib import sha256
    from unittest.mock import MagicMock
    agent, store, _ = client
    store.names = {PEER: "^^", "second": "^^"}
    stamp = int(time.time()) - 1000
    text = "面试时间3号中午12点半带上身份证，不要穿短裤拖鞋，到厂门口给我发个信息"
    store.add(message(1, stamp - 20, text="住宿和伙食需要另外缴费吗"))
    store.add(message(2, stamp, sender=ACCOUNT, text=text))
    store.add(message(3, stamp+9, text="好的"))
    proof = {"event":"2", "last":"3", "direction":"outbound", "stamp":stamp, "digest":sha256(text.encode()).hexdigest()}
    monkeypatch.setattr(agent, "_opening_account_matches", lambda *_: True)
    monkeypatch.setattr(agent, "_recipient_binding_enabled", False)
    monkeypatch.setattr(agent, "_recipient_ocr_enabled", False)
    monkeypatch.setattr(agent, "_fresh_cursors", lambda *_: {CID:(1, 3, 0)})
    monkeypatch.setattr(agent, "_unread_row", lambda *_: None)
    monkeypatch.setattr(agent, "_history_row", lambda *_: (50, 50))
    monkeypatch.setattr(agent, "_foreground_sample", lambda: {"foreground_pid":8, "window_class":"WeWorkWindow"})
    monkeypatch.setattr(agent, "_recipient_search_field", MagicMock(side_effect=[(1,b"a"),(1,b"b"),(1,b"b"),None]))
    monkeypatch.setattr(agent, "_chat_header_frame", lambda: (1,b"header"))
    monkeypatch.setattr(agent, "_chat_transcript", lambda *_: (1,b"screen"))
    monkeypatch.setattr(agent, "_recipient_heading", lambda: (1,b"target"))
    monkeypatch.setattr(agent, "_read_recipient_ocr", lambda *_: text + ("\n不去" if case=="wrong-bubble" else "\n好的"))
    monkeypatch.setattr(agent.win.win32gui, "GetForegroundWindow", lambda: 1)
    monkeypatch.setattr(agent.win.win32gui, "GetWindowRect", lambda _: (0,0,800,600))
    monkeypatch.setattr(agent.win, "click", MagicMock())
    monkeypatch.setattr(agent.win, "hotkey", MagicMock())
    monkeypatch.setattr(agent.win, "tap", MagicMock())
    def navigate(_store, term, _body, *, expect_id, dry, verify_db, log):
        assert term == "点半带上身份证，不要穿短裤拖鞋，到厂" and expect_id == CID
        log("步骤0 前台就位")
        agent.win.hotkey("ctrl", "v")
        agent.win.tap("enter")
        if case == "changed":
            store.add(message(4, stamp + 30, text="取消"))
        log("步骤1 已回车进入会话")
        log("步骤2 已清空输入框残留")
    monkeypatch.setattr(agent.core_send, "send", navigate)
    status, _, _ = agent._send_text(store, "^^", CID, "", route="manual_attachment", log_fn=MagicMock(),
        open_only=True, prepare_draft=True, retry_missing_heading=True, authorize=lambda: True, recovery_anchor=proof)
    assert status == ("ready" if case == "ready" else "blocked")
    agent.win.click.assert_called_once()
    agent.win.tap.assert_not_called()


@pytest.mark.parametrize("name", ["张先生", "🐾", ".", " ", "\u3164", "1a b", "1", "a"])
def test_find_original_turn_from_account_and_unique_inbound(client, name):
    agent, store, _ = client
    store.names = {PEER: name, "second": name}
    store.add(message(1, 100, text="做寒假工"))
    store.add(message(2, 101, text="什么岗位"))
    store.add(message(3, 102, sender="second", cid=f"S:{ACCOUNT}_second", text="什么岗位"))
    assert agent._inbound_search_anchor(store, ACCOUNT, CID) == ("1", "做寒假工")
    assert agent._inbound_search_anchor(store, "different", CID) is None
    store.add(message(4, 103, sender="second", cid=f"S:{ACCOUNT}_second", text="请问这里可以做寒假工吗"))
    assert agent._inbound_search_anchor(store, ACCOUNT, CID) is None


@pytest.mark.parametrize("case", ["gap", "three-part", "card", "older", "intervening", "takeover", "other-account", "duplicate",
                                  "paused", "delayed-text", "delayed-card", "delayed-expired", "delayed-unknown",
                                  "delayed-long", "delayed-rival", "delayed-newer", "delayed-too-old"])
def test_rescan_opening_gap_once_from_the_original_outbox(client, monkeypatch, case):
    agent, store, ledger = client
    stamp = int(time.time()) - (4000 if case == "older" else 80)
    ledger.queue_context(ACCOUNT, "worker")
    row = message(1, stamp - 90000 if case.startswith("delayed") else stamp, text="做暑假工")
    store.add(row)
    ledger.record_incoming(row)
    posted = stamp + 5
    body = "岗位招聘正文"
    if case.startswith("delayed"):
        with ledger._welcome_conn() as db:
            db.execute("""UPDATE reply_log SET status='held',scene='开场',last_step='recipient-blocked'""")
        if case == "delayed-unknown":
            ledger.mark_unknown("1", CID, "回执暂未确认")
        if case == "delayed-expired":
            posted -= 4000
        if case in ("delayed-long", "delayed-rival", "delayed-newer", "delayed-too-old"):
            body = "工厂直发工资，欢迎到现场参观车间和宿舍。" * 6
            posted -= 86401 if case == "delayed-too-old" else 15000
            if case == "delayed-rival":
                store.add(message(3, posted, sender=ACCOUNT, cid=f"S:{ACCOUNT}_other", text=body))
            if case == "delayed-newer":
                store.add(message(3, posted + 2, text="谢谢"))
        if case == "delayed-card":
            store.add(message(3, posted + 3, sender=ACCOUNT, kind=48, text="已有位置"))
    store.add(message(2, posted, sender=ACCOUNT, text=body))
    if case in ("intervening", "duplicate", "card"):
        store.add(message(3, stamp+10, kind=48 if case == "card" else 2,
                          sender=PEER if case == "intervening" else ACCOUNT,
                          text="岗位招聘正文" if case == "duplicate" else "变动"))
    if case == "paused":
        with ledger._welcome_conn() as db:
            db.execute("INSERT INTO reply_queue_overrides(account_id,conv_id,paused,version) VALUES (?,?,1,'v')", (ACCOUNT, CID))
    monkeypatch.setattr(agent, "_opening_account_matches", lambda *_: case != "other-account")
    monkeypatch.setattr(agent.remote_cfg, "takeover_sessions", lambda: {CID} if case == "takeover" else set())
    monkeypatch.setattr(agent.remote_cfg, "abandoned_sessions", set)
    monkeypatch.setattr(agent, "_save_greeted", MagicMock())
    monkeypatch.setattr(agent, "_brain", MagicMock(reply_provider="agent"))
    agent._brain.opening.return_value = {"ok":True, "version":"v", "items":[
        {"seq":1, "kind":"text", "content":body},
        {"seq":2, "kind":"location", "location":{"name":"正门","address":"面试点","lng":113.2,"lat":23.8}}]}
    if case == "three-part":
        agent._brain.opening.return_value["items"].append({"seq":3, "kind":"text", "content":"明天能来面试吗？"})
    audit = MagicMock()
    monkeypatch.setattr(agent, "log", audit)
    for _ in range(2):
        agent._reconcile_opening_gaps(store, {**CFG, "cooldown":2}, ACCOUNT, set())
    cards = ledger.pending_opening_cards(time.time()+30)
    missing = case in ("gap", "three-part", "delayed-text", "delayed-long")
    assert [card["text_id"] for card in cards] == ([CID + ":2"] if missing else [])
    assert agent._brain.log_receipt.call_count == int(missing)
    if case == "delayed-rival":
        audit.assert_called_once_with("opening_gap_blocked", scope="send", message_id="2", check="competing_text")
    if case == "delayed-newer":
        audit.assert_called_once_with("opening_gap_blocked", scope="send", message_id="2", check="outbound_changed")


@pytest.mark.parametrize("case", ["expired", "ready", "question", "attempted", "unknown", "newer", "wrong-version",
                                  "other-account", "duplicate", "older", "takeover", "paused", "disabled",
                                  "manual-hold", "already-sent", "no-receipt", "other-trigger", "new-card"])
def test_timed_out_card_resumes_only_after_confirmed_opening_without_resending_text(client, monkeypatch, case):
    agent, store, ledger = client
    store.names = {PEER: ".", "other": "."}
    ledger.queue_context(ACCOUNT, "worker")
    stamp = int(time.mktime((*time.localtime()[:3], 18, 33, 8, 0, 0, -1)))
    monkeypatch.setattr(agent.time, "time", lambda: stamp + (86401 if case == "older" else 36000))
    body = "[烟花]工厂直发工资，欢迎到现场参观车间和宿舍。" * 6
    greeting = "我已经添加了你，现在我们可以开始聊天了。"
    for row in (message(1, stamp - 4000, text=greeting),
                message(2, stamp - 3900, text="上班时间是几点" if case == "question" else "你好")):
        store.add(row)
        ledger.record_incoming(row)
    store.add(message(3, stamp, sender=ACCOUNT, text=body))
    store.add(message(4, stamp + (1 if case == "duplicate" else 900), cid=f"S:{ACCOUNT}_other",
                      sender=ACCOUNT, text=body))
    if case == "newer":
        store.add(message(5, stamp + 5, text="不用了"))
    if case == "new-card":
        store.add(message(5, stamp + 5, sender=ACCOUNT, kind=48, text="正门"))
    version = "a" * 64
    ledger.record_opening_evidence(CID, CID + ":3", "9" if case == "other-trigger" else "2", 1, body,
                                   [(2, version, stamp, "held", "")])
    state = {"unknown": "unknown", "already-sent": "sent", "ready": "ready"}.get(case, "held")
    with ledger._welcome_conn() as db:
        db.execute("UPDATE reply_log SET scene='开场',status='held',last_step='recipient-blocked' WHERE message_id IN ('1','2')")
        db.execute("UPDATE opening_cards SET created_at=?,state=?,error=?,attempts=?",
                   (stamp + 10, state, "人工暂停" if case == "manual-hold" else "超过位置卡恢复时限", int(case == "attempted")))
        if case == "no-receipt":
            db.execute("UPDATE reply_log SET status='unknown' WHERE message_id LIKE 'opening:%'")
        if case == "paused":
            db.execute("INSERT INTO reply_queue_overrides(account_id,conv_id,paused,version) VALUES (?,?,1,'v')", (ACCOUNT, CID))
    monkeypatch.setattr(agent, "_brain", MagicMock(reply_provider="agent"))
    agent._brain.opening.return_value = {"ok": True, "version": "b" if case == "wrong-version" else version, "items": [
        {"seq": 1, "kind": "text", "content": body},
        {"seq": 2, "kind": "location", "location": {"name": "正门", "address": "面试点", "lng": 113.2, "lat": 23.8}}]}
    agent._brain.opening_card_permission.return_value = "hold" if case == "disabled" else "allow"
    monkeypatch.setattr(agent, "_opening_account_matches", lambda *_: case != "other-account")
    monkeypatch.setattr(agent, "_recipient_binding_enabled", False)
    monkeypatch.setattr(agent, "_last_reply_at", 0)
    monkeypatch.setattr(agent, "desktop_send_ready", lambda *_: (True, ""))
    monkeypatch.setattr(agent.remote_cfg, "takeover_sessions", lambda: {CID} if case == "takeover" else set())
    monkeypatch.setattr(agent.remote_cfg, "abandoned_sessions", set)
    monkeypatch.setattr(agent, "_send_text", MagicMock(return_value=("ready", "", "")))
    monkeypatch.setattr(agent, "_send_opening_card", MagicMock(return_value=("sent", "已确认", CID + ":6")))
    for _ in range(2):
        agent._reconcile_opening_gaps(store, CFG, ACCOUNT, set())
        agent._resume_opening_cards(store, CFG, ACCOUNT)
    sent = case in ("expired", "ready", "question")
    assert agent._send_text.call_count == agent._send_opening_card.call_count == int(sent)
    if sent:
        args, kwargs = agent._send_text.call_args
        assert args[2:] == (CID, "") and kwargs["open_only"]
        assert kwargs["posted_opening"][-1] == "dated-posted"
    with ledger._welcome_conn() as db:
        outcomes = [r[0] for r in db.execute("SELECT status FROM reply_log WHERE message_id IN ('1','2') ORDER BY id")]
        if sent:
            assert tuple(db.execute("SELECT state,attempts,message_id FROM opening_cards").fetchone()) == ("sent", 1, CID + ":6")
        assert outcomes == (["skipped", "skipped"] if sent and case != "question" else ["held", "held"])


@pytest.mark.parametrize("case", [
    "restart", "sent-but-crashed", "changed-after-crash", "uncertain", "stale", "changed-plan", "takeover", "paused",
    "manual", "new-message", "namesake", "server-sent", "offline", "other-account", "no-audit",
    "before-enter", "after-body", "already-card", "new-question", "first-invitation",
])
def test_complete_only_missing_opening_after_confirmed_agent_answer(client, monkeypatch, tmp_path, case):
    agent, store, ledger = client
    start = int(time.mktime((*time.localtime()[:3], 10, 0, 0, 0, 0, -1)))
    now = start + 3300
    monkeypatch.setattr(agent.time, "time", lambda: now)
    ledger.queue_context(ACCOUNT, "before")
    cfg = {**CFG, "_reply_mode_enabled": True, "cooldown": 0}
    brain = MagicMock(reply_provider="agent")
    brain.flow.return_value = {"nodes": []}
    brain.plan_identity.return_value = {"opening": "v1"}
    brain.opening_state.return_value = {"ok": case != "offline", "sent": case == "server-sent"}
    brain.opening_card_permission.return_value = "allow"
    body = "电子厂招聘，长白班，提供食宿，具体薪资请看以下内容。"
    invite = "明天方便到公司面试入职吗？"
    card = {"name": "广州夏园集合点", "address": "面试集合点", "lng": 113.5, "lat": 23.08}
    opening = {"ok": True, "version": "v1", "items": [
        {"seq": 1, "kind": "text", "content": body, "delay_ms": 0},
        {"seq": 2, "kind": "location", "location": card, "delay_ms": 0},
        {"seq": 3, "kind": "text", "content": invite, "delay_ms": 0},
    ]}
    brain.opening.return_value = opening
    monkeypatch.setattr(agent, "_brain", brain)
    monkeypatch.setattr(agent, "_flow_state", agent.flow_state_mod.FlowState(tmp_path / "flow.db"))
    monkeypatch.setattr(agent, "GREET_STATE", tmp_path / "greeted.json")
    monkeypatch.setattr(agent, "_opening_account_matches", lambda *_: case != "other-account")
    monkeypatch.setattr(agent, "wal_signature", lambda *_: "stable")
    monkeypatch.setattr(agent, "_check_reply_mode", lambda *_: True)
    monkeypatch.setattr(agent, "desktop_send_ready", lambda *_: (True, ""))
    monkeypatch.setattr(agent.remote_cfg, "takeover_sessions", lambda: {CID} if case == "takeover" else set())
    monkeypatch.setattr(agent.remote_cfg, "abandoned_sessions", set)
    monkeypatch.setattr(agent, "_recipient_binding_enabled", True)
    monkeypatch.setattr(agent.remote_cfg, "recipient_binding_account_active", lambda *_: True)
    monkeypatch.setattr(agent.remote_cfg, "recipient_bindings", lambda *_: {})
    monkeypatch.setattr(agent, "_refresh_recipient_recoveries", lambda *_: None)
    greeting = "我已经添加了你，现在我们可以开始聊天了。"
    store.add(message(1, start, text=greeting))
    store.add(message(2, start + 2, sender=ACCOUNT, text="你好啊，你目前在哪个区，多大年龄呢"))
    inbound = {**message(3, start + 33, text="20 中山"), "conv_name": "Asky"}
    store.add(inbound)
    assert ledger.record_incoming(inbound)
    answer = "20岁可以的，周一到周六上午到广州夏园集合点面试，你打算哪天过来？"
    if case == "first-invitation":
        answer = "20岁可以的。长白班，包吃住，坐班为主，车间有空调。"
    identity = agent._reply_plan_identity(cfg, inbound["text"], ACCOUNT)
    ledger.save_reply_plan(CID, "3", identity, {"ok": True, "reply": answer, "parts": [answer]})
    assert ledger.begin_reply_attempt("3", CID, "Agent", answer)
    ledger.mark_sent("3", CID, "Agent", answer, verified=True)
    store.add(message(4, now - 1, sender=ACCOUNT, text=answer))
    with ledger._welcome_conn() as db:
        if case != "no-audit":
            db.execute("""INSERT INTO reply_recoveries
                (conv_id,message_id,operator,reason,previous_status,requested_at,outcome,finished_at)
                VALUES (?,'3','自动补回','按首次年龄地区问答和原私聊时间核对未发开场','held',?,'held',?)""",
                (CID, start + 60, start + 90))
        if case == "paused":
            db.execute("INSERT INTO reply_queue_overrides(account_id,conv_id,paused,version) VALUES (?,?,1,'v')",
                       (ACCOUNT, CID))
    if case == "namesake":
        store.names["other"] = "Asky"
    if case == "changed-plan":
        brain.plan_identity.return_value = {"opening": "v2"}
    if case in ("manual", "new-message", "already-card"):
        store.add(message(5, now, sender=PEER if case == "new-message" else ACCOUNT,
                          kind=6 if case == "already-card" else 2, text="新消息"))
    if case == "stale":
        now += 3700
    else:
        now += 400  # The Agent reply is recent, but its inbound is over an hour old.
    texts = []

    def send(_store, name, cid, text, **options):
        nonlocal now
        assert cid == CID and name == "Asky"
        if options.get("open_only"):
            return "ready", "", ""
        if options["route"] == "auto":
            return "sent", "confirmed", CID + ":9"
        if case == "before-enter":
            store.add(message(5, now, sender=ACCOUNT, text="人工接待"))
            assert not options["dispatch_guard"]()
            options["evidence"]["unsent"] = True
            return "blocked", agent._RECIPIENT_BLOCKED, ""
        if case not in ("new-question", "first-invitation"):
            assert options["dispatch_guard"]() and options["confirmed_reply"][0] == "4"
        texts.append(text)
        now += 8
        if case != "uncertain":
            store.add(message(5 + len(texts), now, sender=ACCOUNT, text=text))
        if case in ("sent-but-crashed", "changed-after-crash", "uncertain"):
            raise InterruptedError()
        return "sent", "confirmed", f"{CID}:{5 + len(texts)}"

    monkeypatch.setattr(agent, "_send_text", send)
    native = MagicMock(return_value=("sent", "confirmed", CID + ":8"))
    monkeypatch.setattr(agent, "_send_opening_card", native)
    if case in ("new-question", "first-invitation"):
        question = {**message(5, now - 10, text="工资多少"), "conv_name": "Asky"}
        store.add(question)
        ledger.record_incoming(question)
        brain.chat.return_value = {"ok": True, "reply": "工资按岗位计算", "trace_id": "trace"}
        agent.drain(store, cfg)
        assert texts == ([body, invite] if case == "first-invitation" else [body])
        assert native.call_count == 1 and brain.chat.call_count == 1
        assert len(opening["items"]) == 3
        return
    if case in ("sent-but-crashed", "changed-after-crash", "uncertain"):
        with pytest.raises(InterruptedError):
            agent._reconcile_opening_gaps(store, cfg, ACCOUNT, set())
    else:
        agent._reconcile_opening_gaps(store, cfg, ACCOUNT, set())
    if case == "after-body":
        store.add(message(7, now + 1, text="先等一下"))
    if case == "changed-after-crash":
        opening["version"] = "v2"
    restarted = load_reply_store(tmp_path / "reply.db")
    restarted.queue_context(ACCOUNT, "after")
    monkeypatch.setattr(agent, "rlog", restarted)
    for _ in range(2):
        now += 10
        agent._reconcile_unconfirmed_openings(store, cfg, ACCOUNT, set())
        agent._reconcile_opening_gaps(store, cfg, ACCOUNT, set())
        agent._resume_opening_cards(store, cfg, ACCOUNT)
    complete = case in ("restart", "sent-but-crashed")
    assert texts == ([body] if complete or case in ("uncertain", "after-body", "changed-after-crash") else [])
    assert native.call_count == int(complete)
    if complete:
        assert native.call_args.args[2] == card
        assert restarted.opening_card_evidence(CID) == {CID + ":8"}
        assert restarted.opening_texts(CID) == [body]
    assert not brain.chat.called
    with restarted._welcome_conn() as db:
        assert tuple(db.execute("SELECT status,reply_text,attempts FROM reply_log WHERE message_id='3'").fetchone()) == (
            "sent", answer, 1)


def test_numeric_opening_sender_matches_only_the_signed_in_account(client):
    agent, store, _ = client
    store.account = "12345"
    cid = "S:12345_67890"
    stamp = int(time.time()) - 100
    store.add(message(1, stamp, cid=cid, sender=12345, text="已发招聘正文"))
    store.add(message(2, stamp + 1, cid=cid, sender=67890, kind=6, text="对方的位置"))
    store.add(message(3, stamp + 2, cid=cid, sender=12345, kind=6, text="正门"))
    history = agent._opening_history(store, store.account, cid)
    assert [row[0] for row in history] == [3, 1]
    assert agent._location_outbound(store, cid, cid + ":1") == {"3": "正门"}


@pytest.mark.parametrize("case", ["match", "outdated", "inbound", "newer", "wrong-id", "other-account",
                                  "competing", "older-competitor", "different-body", "switched", "wrong-row",
                                  "delayed-copy", "same-minute", "unknown-time", "yesterday", "too-recent"])
def test_location_resume_for_read_punctuation_requires_unique_latest_outbound(client, monkeypatch, case):
    agent, store, _ = client
    store.names = {PEER: ".", "other": "."}
    stamp = int(time.time()) - (24 * 3600 + 1 if case == "outdated" else 180)
    timed = case in ("delayed-copy", "same-minute", "unknown-time", "yesterday", "too-recent")
    if timed:
        stamp = int(time.mktime((*time.localtime()[:3], 18, 33, 8, 0, 0, -1)))
        delay = {"too-recent": 180, "yesterday": 36000}.get(case, 4 * 3600)
        monkeypatch.setattr(agent.time, "time", lambda: stamp + delay)
    body = ("[烟花]工厂直发工资，入职可先到现场参观工作环境和宿舍。"
            "主要是负责包装和组装，安排岗位前可以看一下具体工作内容，有问题随时问我。"
            "面试请带好身份证原件，到达工厂正门后给我打电话，我会出来接你一起进厂。")
    store.add(message(1, stamp - 90000, text="你好"))
    store.add(message(2, stamp, sender=PEER if case == "inbound" else ACCOUNT, text=body))
    store.add(message(8, stamp - 600, sender=ACCOUNT, cid=f"S:{ACCOUNT}_third",
                      text="工厂直发工资，目前有意向参加面试吗？"))
    if case in ("competing", "older-competitor"):
        store.add(message(3, stamp - (8000 if case == "older-competitor" else 5),
                          cid=f"S:{ACCOUNT}_other", sender=ACCOUNT, text=body))
    if timed:
        rival_time = {"same-minute": stamp + 15, "unknown-time": 0}.get(case, stamp - 8000)
        store.add(message(3, rival_time, cid=f"S:{ACCOUNT}_other", sender=ACCOUNT, text=body))
    if case == "newer":
        store.add(message(4, stamp + 2, text="不用了"))
    pair = agent._posted_opening(store, "other" if case == "other-account" else ACCOUNT, CID,
                                 CID + (":9" if case == "wrong-id" else ":2"),
                                 body + "改动" if case == "different-body" else body)
    if case not in ("match", "switched", "wrong-row", "delayed-copy", "yesterday"):
        assert pair is None
        return
    assert pair
    assert pair[-1] == ("dated-posted" if case == "yesterday" else "timed-posted" if timed else "posted")
    monkeypatch.setattr(agent, "_recipient_ocr_enabled", False)
    monkeypatch.setattr(agent, "_recipient_heading", lambda: None)
    monkeypatch.setattr(agent, "_chat_header_frame", lambda: (1, "same"))
    monkeypatch.setattr(agent, "_opening_account_matches", lambda *_: True)
    monkeypatch.setattr(agent, "_fresh_cursors", lambda *_: {CID: (1, 2, 0)})
    monkeypatch.setattr(agent, "_recipient_search_field", lambda: (1, b"search"))
    monkeypatch.setattr(agent, "_opening_pair_row", lambda *args: (120, 140))
    monkeypatch.setattr(agent, "_active_preview_row", lambda *_: case != "wrong-row")
    monkeypatch.setattr(agent, "_chat_transcript", lambda *_: ("region", b"screen"))
    monkeypatch.setattr(agent, "_read_recipient_ocr", lambda *_: body if case != "switched" else body + "\n另一条来信")
    monkeypatch.setattr(agent.win, "win32gui", MagicMock(), raising=False)
    agent.win.win32gui.GetForegroundWindow.return_value = 1
    agent.win.win32gui.GetWindowRect.return_value = (10, 20, 810, 620)
    for attr in ("click", "tap", "hotkey"):
        monkeypatch.setattr(agent.win, attr, MagicMock(), raising=False)

    def open_chat(_store, term, content, *, expect_id, verify_db, dry, log):
        assert dry and expect_id == CID
        log("步骤0 前台就位")
        agent.win.hotkey("ctrl", "v")
        agent.win.tap("enter")
        log("步骤1 打开私聊")
        return {"ok": True}

    agent.core_send.send.side_effect = open_chat
    status, _, _ = agent._send_text(store, ".", CID, "", route="opening_card_recovery", log_fn=MagicMock(),
                                     open_only=True, recovery_term=".", posted_opening=pair)
    assert status == ("ready" if case in ("match", "delayed-copy") else "blocked")
    agent.win.click.assert_called_once_with(130, 160)
    agent.win.tap.assert_not_called()


@pytest.mark.parametrize("case", ["ok", "wrong-minute", "today", "ambiguous", "off-center", "not-outgoing",
                                  "wrong-start", "later-bubble", "lost-final-word", "other-body", "wrong-clock"])
def test_dated_posted_card_requires_original_clock_and_complete_bubble(client, monkeypatch, case):
    agent, _, _ = client
    stamp = int(time.mktime((*time.localtime()[:3], 18, 33, 8, 0, 0, -1)))
    monkeypatch.setattr(agent.time, "time", lambda: stamp + 36000)
    body = "[烟花]工厂直发工资，欢迎咨询\n" + "可以先到工厂看一下环境和宿舍，交通方便。" * 5 + "找我看车间+办理入职"
    pair = ("2", stamp, stamp, body, "工厂直发", CID + ":2", "dated-posted")
    raw = b"pixels"
    monkeypatch.setattr(agent, "_transcript_rgb", lambda frame: (raw, 1200, 840) if frame == b"same" else None)
    bands = [[548, 30, 652, 51], [178, 110, 938, 137], [178, 154, 1174, 182], [178, 198, 314, 226]]
    if case == "off-center":
        bands[0] = [16, 30, 120, 51]
    if case == "not-outgoing":
        bands[-1][0] = 18
    if case == "ambiguous":
        bands.append([548, 271, 652, 292])
    monkeypatch.setattr(agent, "_transcript_bands", lambda *args: bands)
    label = {"wrong-minute": "昨天18:34", "today": "18:33"}.get(case, "昨天18：33")
    start = "其他岗位，入职说明" if case == "wrong-start" else "烟花工厂直发工资"
    reader = MagicMock(return_value=label + "\n" + start)
    monkeypatch.setattr(agent, "_dated_line_ocr", reader)
    first = body[:-3]
    if case == "wrong-clock":
        first = "昨天18:35\n" + first
    if case == "later-bubble":
        first += "\n暂时不去"
    if case == "other-body":
        first = "另一家企业的介绍" * 17 + first[-16:]
    retry = MagicMock(return_value=case != "lost-final-word")
    monkeypatch.setattr(agent, "_reread_posted_suffix", retry)
    assert agent._verify_posted_transcript(pair, first, b"same") == (case == "ok")
    if case in ("later-bubble", "other-body", "wrong-clock"):
        retry.assert_not_called()
    if case == "ok":
        assert reader.call_args.args[3] == bands[:2]
        retry.assert_called_once_with(pair, (raw, 1200, 840))


@pytest.mark.parametrize("case", ["complete", "partial", "changed", "added"])
def test_posted_suffix_rechecks_the_entire_same_frame(client, monkeypatch, case):
    agent, _, _ = client
    body = "工厂直发工资，工资按时到账，欢迎先到厂门口看工作环境。" * 5 + "找我看车间+办理入职"
    pair = ("2", 0, 0, body, "工厂直发", CID + ":2", "posted")
    decoded = ((b"\0" + b"\xc9\xe7\xff" * 640) * 240, 640, 240)
    shot = MagicMock()
    monkeypatch.setitem(sys.modules, "screenshot", shot)
    second = {"partial": body[:-1], "changed": "另一个岗位" * 30 + body[-12:], "added": body + "暂时不去"}.get(case, body)
    monkeypatch.setattr(agent, "_read_recipient_ocr", MagicMock(return_value=second))
    assert agent._reread_posted_suffix(pair, decoded) == (case == "complete")
    assert shot.encode_png.call_args_list[0].args[:2] == (640, 240)
    assert agent._read_recipient_ocr.call_count <= 2


@pytest.mark.parametrize("case", ["one", "twins", "short", "draft", "wrong-day"])
def test_dated_posted_preview_separates_a_short_followup(client, monkeypatch, case):
    agent, _, _ = client
    stamp = int(time.mktime((*time.localtime()[:3], 18, 33, 8, 0, 0, -1)))
    monkeypatch.setattr(agent.time, "time", lambda: stamp + (7200 if case == "wrong-day" else 36000))
    shot = MagicMock()
    monkeypatch.setitem(sys.modules, "screenshot", shot)
    shot.grab.side_effect = [(800, 400, b""), (1600, 800, bytes(1600 * 800 * 4))]
    monkeypatch.setattr(agent.win, "win32gui", MagicMock(), raising=False)
    agent.win.win32gui.GetForegroundWindow.return_value = 1
    monkeypatch.setattr(agent, "_chat_pane_left", lambda *_: 300)
    label = {"short": "工厂直发", "draft": "[草稿][烟花]工厂直发工资"}.get(case, "[烟工厂直发工资．")
    lines = [{"text": label, "y": 406}, {"text": "工厂直发工资亲自面试", "y": 532}]
    if case == "twins":
        lines.append({"text": "[烟花]工厂直发工资", "y": 280})
    monkeypatch.setattr(agent, "_read_recipient_ocr", lambda *a, **kw: agent.json.dumps({"lines": lines}))
    pair = ("2", stamp, stamp, "[烟花]工厂直发工资，欢迎咨询", "工厂直发", CID + ":2", "dated-posted")
    assert agent._opening_pair_row(pair, 1) == ((120, 203) if case == "one" else None)


@pytest.mark.parametrize("nickname", ["张先生", " ", "🐾", "1a b", ".", "9"])
def test_short_job_questions_identify_only_the_original_chat(client, nickname):
    agent, store, _ = client
    store.names = {PEER: nickname, "other": nickname}
    store.add(message(1, 100, text="想做暑假工？"))
    assert agent._inbound_search_anchor(store, ACCOUNT, CID) == ("1", "想做暑假工")
    assert agent._visible_inbound_matches(store, CID, ("1", "想做暑假工"), "想做暑假工？")
    store.add(message(2, 101, sender="other", cid=f"S:{ACCOUNT}_other", text="想做暑假工!"))
    assert agent._inbound_search_anchor(store, ACCOUNT, CID) is None
    store.add(message(3, 102, text="包住吗"))
    store.add(message(4, 103, text="夜班吗"))
    anchor = agent._inbound_search_anchor(store, ACCOUNT, CID)
    assert anchor == ("4", "夜班吗")
    assert agent._visible_inbound_matches(store, CID, anchor, "包住吗\n夜班吗")
    assert not agent._visible_inbound_matches(store, CID, anchor, "夜班吗")
    assert not agent._visible_inbound_matches(store, CID, anchor, "夜班吗\n包住吗")
    store.add(message(5, 104, sender="other", cid=f"S:{ACCOUNT}_other", text="上夜班吗"))
    assert agent._inbound_search_anchor(store, ACCOUNT, CID) is None


@pytest.mark.parametrize("case", [
    "extra-glyph", "video", "wrong-chat", "reversed", "independent", "other-author",
    "conflicting-line", "shared-question", "shared-answer", "duplicate", "late", "intervening",
    "wrong-time", "other-account", "different-word", "two-edits", "unrelated-message",
])
def test_paired_history_requires_two_independent_unique_messages(client, case):
    agent, store, _ = client
    store.names = {PEER: "。", "second": "。"}
    question = "有工作视频吗"
    answer = "有的，这是咱们这个岗位的面试说明视频，你先看下车间环境和岗位情况"
    observed = "有工作视颁吗"
    if case == "extra-glyph":
        question, observed = "需要带行李嘛", "需要带行李嘛😂"
        answer = "没有硬性要求，看你自己方便，怎么方便怎么来。当天办理入职当天就安排吃住"
    store.add(message(1, 100, text=question))
    if case == "intervening":
        store.add(message(2, 120, text="先不用发了"))
    store.add(message(3, 800 if case == "late" else 513, text=answer,
                      sender=PEER if case == "other-author" else ACCOUNT))
    if case in ("shared-question", "shared-answer", "conflicting-line"):
        rival = {"shared-question": "有工作视频么", "shared-answer": answer, "conflicting-line": observed}
        store.add(message(4, 600, sender="second", cid="R:team", text=rival[case]))
    lines = [observed, "昨天 " + time.strftime("%H:%M", time.localtime(513)), answer[:17], answer[17:]]
    if case == "extra-glyph":
        del lines[1]
    if case == "wrong-time":
        lines[1] = "昨天 " + time.strftime("%H:%M", time.localtime(733))
    if case == "other-account":
        store.account = "other"
    if case == "different-word":
        lines[0] = "有工作视频哦吗"
    if case == "two-edits":
        lines[0] = "有工作视吗频"
    if case == "unrelated-message":
        lines.insert(1, "另一条不相关的来信")
    if case == "wrong-chat":
        lines[0] = "想看宿舍视频"
    if case == "independent":
        lines = [observed]
    if case == "duplicate":
        lines.insert(0, observed)
    if case == "reversed":
        lines.reverse()
    anchor = ("1", question)
    matched = agent._visible_inbound_matches(store, CID, anchor, "\n".join(lines))
    assert matched == (case in ("extra-glyph", "video"))


@pytest.mark.parametrize("case", [
    "merged", "middle", "split-reply", "emoji", "emoji-artifact", "duplicate-question",
    "same-shape", "other-chat", "group-copy", "fragment-copy", "swapped", "irrelevant",
    "short-answer", "other-time", "same-clock-other-day", "unexpected-line", "other-window",
    "narrow-video", "narrow-emoji", "unrelated-suffix", "short-prefix-only",
])
def test_history_fragments_require_unique_adjacent_reply(client, case):
    agent, store, _ = client
    question = "有工作视频吗"
    answer = "有的，这是咱们这个岗位的面试说明视频，你先看下车间环境和岗位情况"
    observed = "有工作褥吗"
    if case == "middle":
        observed = "有工怍视频吗"
    if case in ("emoji", "emoji-artifact", "narrow-emoji"):
        question = "需要带行李嘛"
        observed = "需要芾行李嘛" + ("😂" if case == "emoji" else "☻·")
        answer = "没有硬性要求，看你自己方便，怎么方便怎么来。当天办理入职当天就安排吃住"
    stamp = int(time.time()) - 60
    store.add(message(1, stamp - 50, text=question))
    store.add(message(2, stamp, sender=ACCOUNT, text=answer))
    store.add(message(3, stamp, sender="second", cid=f"S:{ACCOUNT}_second", text="有工作吗"))
    if case in ("same-shape", "other-chat", "group-copy", "fragment-copy"):
        rival = {"same-shape": "有工作图片吗", "other-chat": observed,
                 "group-copy": answer, "fragment-copy": answer[:18]}[case]
        store.add(message(4, stamp, sender="second", cid="R:other", text=rival))
    if case == "swapped":
        observed = "有工作频视吗"
    if case == "irrelevant":
        observed = "有宿舍照片吗"
    lines = [observed, time.strftime("%H:%M", time.localtime(stamp)), answer[:17], answer[17:]]
    if case == "narrow-video":
        lines[2:] = ["有的，这是咱们这个岗位的面试说明视", "频，你先音下车间环墳和岗位情况·这"]
    if case == "narrow-emoji":
        lines[2:] = ["没有硬性要求，你目己方便，怎么方", "便怎么来。当天办理入职当天就安排吃"]
        store.add(message(5, stamp, sender=ACCOUNT, cid="R:other", text="没有硬性要求，周末也可以"))
    if case == "short-prefix-only":
        lines[2:] = ["好好好好好好好" + answer[7:]]
    if case == "unrelated-suffix":
        lines[0] = "有工作视频吗不用"
    if case == "split-reply":
        lines[2] = lines[2].replace("岗位", "岗立")
    if case == "short-answer":
        lines[2:] = [answer[:13]]
    if case == "unexpected-line":
        lines.insert(2, "刚才另一个人问的")
    if case == "duplicate-question":
        lines.insert(0, observed)
    if case == "other-time":
        lines[1] = time.strftime("%H:%M", time.localtime(stamp + 300))
    if case == "same-clock-other-day":
        lines[1] = "前天" + lines[1]
    if case == "other-window":
        store.account = "other"
    assert agent._visible_inbound_matches(store, CID, ("1", question), "\n".join(lines)) is (
        case in ("merged", "middle", "split-reply", "emoji", "emoji-artifact", "narrow-video", "narrow-emoji"))


@pytest.mark.parametrize("case", [
    "clipped", "reordered", "other-account", "other-sender", "same-inbound", "same-reply",
    "wrong-anchor", "new-topic", "time-gap", "incomplete", "unrelated-line", "other-turn",
])
def test_clipped_search_result_requires_a_unique_preceding_exchange(client, case):
    agent, store, _ = client
    question = "周一看车间入职，周二就可以上班是吧"
    answer = "对的，周一下午到厂里看车间，合适的话当天办理入职、安排吃住，隔天周二就可以直接上岗了，不用体检"
    term = "需要带行李嘛"
    store.add(message(1, 100, text=question))
    store.add(message(2, 130, text=answer, sender=PEER if case == "other-sender" else ACCOUNT))
    if case == "other-turn":
        store.add(message(3, 140, text="换个话题"))
    store.add(message(4, 3000 if case == "time-gap" else 150, text=term))
    if case in ("same-inbound", "same-reply"):
        store.add(message(5, 200, cid="R:group", sender="someone",
                          text=question if case == "same-inbound" else answer))
    if case == "other-account":
        store.account = "other"
    lines = [question[:9], question[9:], answer[:11], answer[11:22], answer[22:34], answer[34:]]
    if case == "reordered":
        lines = lines[2:] + lines[:2]
    if case == "new-topic":
        lines.append("无关会话的其他内容")
    if case == "unrelated-line":
        lines.insert(2, "不相关的消息")
    if case == "incomplete":
        lines = lines[:3]
    anchor = ("4", "有工作视频吗" if case == "wrong-anchor" else term)
    assert agent._visible_inbound_matches(store, CID, anchor, "\n".join(lines)) is (case == "clipped")


@pytest.mark.parametrize("text", ["我是boss上联系的", "BOSS直聘上沟通过的", "我在boss上咨询过"])
def test_job_source_anchor_must_be_unique_even_across_capitalization(client, text):
    agent, store, _ = client
    store.names = {PEER: "   "}
    store.add(message(1, int(time.time()), text=text))
    assert agent._inbound_search_anchor(store, ACCOUNT, CID) == ("1", text)
    assert agent._visible_inbound_matches(store, CID, ("1", text), text.swapcase())
    store.add(message(2, int(time.time()), sender="other", cid=f"S:{ACCOUNT}_other", text=text.swapcase()))
    assert agent._inbound_search_anchor(store, ACCOUNT, CID) is None


@pytest.mark.parametrize("text", ["我是张先生", "我是boss王先生", "我是boss上联系的13900000000", "boss姓名张先生"])
def test_job_source_anchor_excludes_personal_details(client, text):
    agent, store, _ = client
    store.add(message(1, int(time.time()), text=text))
    assert agent._inbound_search_anchor(store, ACCOUNT, CID) is None


def test_chat_transcript_includes_lower_bubbles_but_excludes_toolbar_and_draft(client, monkeypatch):
    agent, _, _ = client
    screenshot = MagicMock()
    monkeypatch.setitem(sys.modules, "screenshot", screenshot)
    monkeypatch.setattr(agent.win, "win32gui", MagicMock(), raising=False)
    agent.win.win32gui.GetForegroundWindow.return_value = 1
    monkeypatch.setattr(agent.compat, "detect_input_box", lambda *_: (310, 480, 770, 590), raising=False)
    enlarged = bytearray(1600 * 1200 * 4)
    for x, y, label in [(360, 440, b"bubble"), (360, 460, b"toolbar"), (360, 520, b"draft"),
                        (230, 410, b"sidebar"), (790, 410, b"profile")]:
        position = (y * 2 * 1600 + x * 2) * 4
        enlarged[position:position + len(label)] = label
    screenshot.grab.side_effect = [(800, 600, b""), (1600, 1200, bytes(enlarged))]
    screenshot.encode_png.side_effect = lambda w, h, pixels: pixels
    region, crop = agent._chat_transcript(1)
    assert b"bubble" in crop
    assert all(label not in crop for label in (b"toolbar", b"draft", b"sidebar", b"profile"))
    monkeypatch.setattr(agent.compat, "detect_input_box", lambda *_: pytest.fail("must use original bounds"))
    enlarged[(520 * 2 * 1600 + 720) * 4] = 255
    screenshot.grab.side_effect = [(1600, 1200, bytes(enlarged))]
    assert agent._chat_transcript(1, region) == (region, crop)
    enlarged[(440 * 2 * 1600 + 720) * 4] = 255
    screenshot.grab.side_effect = [(1600, 1200, bytes(enlarged)), (1600, 1100, bytes(enlarged))]
    assert agent._chat_transcript(1, region) != (region, crop)
    assert agent._chat_transcript(1, region) is None
    agent.win.win32gui.GetForegroundWindow.return_value = 2
    assert agent._chat_transcript(2, region) is None


@pytest.mark.parametrize("found", [None, (310, 545, 770, 590), (310, 470, 770, 590)])
def test_selected_draft_never_changes_transcript_boundary(client, monkeypatch, found):
    agent, _, _ = client
    width, height = 800, 600
    pixels = bytearray(width * height * 4)
    for y in range(470, 591):
        offset = (y * width + 310) * 4
        pixels[offset:offset + 461 * 4] = b"\xff" * (461 * 4)
    for y in range(507, 545):
        offset = (y * width + 320) * 4
        pixels[offset:offset + 440 * 4] = b"\x80" * (440 * 4)
    monkeypatch.setattr(agent, "_chat_pane_left", lambda *_: 290)
    monkeypatch.setattr(agent.compat, "detect_input_box", lambda *_: found, raising=False)
    assert agent._transcript_box(pixels, width, height) == (310, 470, 770, 590)
    if not found:
        assert agent._transcript_box(bytes(len(pixels)), width, height) is None


def test_shared_display_name_uses_the_original_peers_own_alternative(client):
    agent, store, _ = client
    store.names = {PEER: "小张应聘", "second": "张先生"}
    with closing(store._conn("user.db")) as conn, conn:
        conn.execute("INSERT INTO external_user_relation_v3 VALUES (?, '张先生', '')", (PEER,))
    assert agent._recipient_search_choice(store, CID) == ("张先生", "小张应聘", False)
    store.names["third"] = "小张应聘"
    assert agent._recipient_search_choice(store, CID) == ("张先生", "张先生", False)


@pytest.mark.parametrize("name", ["张先生", "🐾", ".", " ", "1a b"])
@pytest.mark.parametrize("change", ["none", "wrong-chat", "switched", "account", "stuck", "no-match",
                                    "expanded-composer", "switched-after-paste", "cleared-draft", "caret",
                                    "late-title", "title-keeps-changing", "new-window", "title-after-proof",
                                    "registration", "registration-switched", "header-loading", "job-recovery",
                                    "no-header", "switched-window", "cursor-conflict"])
def test_read_chat_needs_its_unique_inbound_in_the_open_chat(client, monkeypatch, name, change):
    agent, store, _ = client
    store.names = {PEER: name, "rival": name}
    store.add(message(1, 100, text="做寒假工"))
    store.add(message(2, 101, text="什么岗位"))
    store.add(message(3, 102, sender="rival", cid=f"S:{ACCOUNT}_rival", text="什么岗位"))
    registration = change.startswith("registration")
    job_recovery = change == "job-recovery"
    if job_recovery:
        store.names = {PEER: name}
        with closing(store._conn("user.db")) as conn, conn:
            conn.execute("INSERT INTO external_user_relation_v3 VALUES (?,?,?)", (PEER, "招聘咨询客户", ""))
        store.add(message(4, 103, text="想问下是啥工种呢？"))
    if registration:
        store.add(message(4, 103, text="张小明13800138000"))
    monkeypatch.setattr(agent, "_recipient_ocr_enabled", False)
    monkeypatch.setattr(agent, "_recipient_heading", lambda: None)
    title = (1, "same title")
    headers = {"header-loading": [None], "no-header": [None, None],
               "switched-window": [(2, "other window")]}.get(change, [])
    monkeypatch.setattr(agent, "_chat_header_frame", lambda: headers.pop(0) if headers else title)
    if change == "cursor-conflict":
        monkeypatch.setattr(agent, "_fresh_cursors", MagicMock(side_effect=[
            {CID: (1, 2, 0), "other": (1, 2, 1)}, {CID: (1, 2, 0), "other": (1, 3, 0)},
        ]))
    monkeypatch.setattr(agent, "_history_row", lambda hwnd, term: None if change == "no-match" else (152, 130))
    monkeypatch.setattr(agent.win, "win32gui", MagicMock(), raising=False)
    agent.win.win32gui.GetForegroundWindow.return_value = 1
    agent.win.win32gui.GetWindowRect.return_value = (10, 20, 810, 620)
    monkeypatch.setattr(agent.win, "click", MagicMock(), raising=False)
    monkeypatch.setattr(agent, "_opening_account_matches", lambda *_: store.account == ACCOUNT)
    frames = [(1, b"pre"), (1, b"term"), (1, b"term"), (1, b"term") if change == "stuck" else None]
    if change == "caret":
        frames[2] = (1, b"term with blinking caret")
    monkeypatch.setattr(agent, "_recipient_search_field", MagicMock(side_effect=frames))
    visible = b"chat"
    monkeypatch.setattr(agent, "_chat_transcript", lambda *_: ("region", visible))

    def recognize(*args, **kwargs):
        nonlocal title
        if change == "late-title":
            title = (1, "rendered title")
        if change == "title-keeps-changing":
            title = (1, title[1] + "!")
        if change == "new-window":
            title = (2, "same title")
        if change == "wrong-chat" or visible.startswith(b"wrong"):
            return "另一位\n什么岗位"
        if registration:
            return "手机号码\n张 小 明 13800138000"
        return "好的\n想问下是啥工种呢？" if job_recovery else "做 寒 假 工\n什么岗位"

    monkeypatch.setattr(agent, "_read_recipient_ocr", recognize)
    monkeypatch.setattr(agent, "_outbound_snapshot", MagicMock(side_effect=[{}, {"4": "岗位介绍"}]))
    monkeypatch.setattr(agent.win, "tap", MagicMock(), raising=False)
    monkeypatch.setattr(agent.win, "hotkey", MagicMock(), raising=False)

    def sender(_store, term, body, *, expect_id, verify_db, log):
        nonlocal visible, title
        assert term == ("想问下是啥工种呢" if job_recovery else "做寒假工") and expect_id == CID
        log("步骤0 前台就位")
        agent.win.hotkey("ctrl", "v")
        agent.win.tap("enter")
        log("步骤1 已回车进入会话")
        if change == "title-after-proof":
            title = (1, "different chat")
        if change == "switched":
            visible = b"wrong chat with same title"
        if change == "cleared-draft":
            visible = b"same incoming line after deleting an old draft"
        if change == "account":
            store.account = "different"
        agent.win.hotkey("ctrl", "v")
        if change == "expanded-composer":
            visible = b"same inbound with smaller chat area"
        if change in ("switched-after-paste", "registration-switched"):
            visible = b"wrong"
        log("步骤3 输入框校验通过")
        agent.win.tap("enter")
        return {"ok": True, "conversation_id": CID}

    agent.core_send.send.side_effect = sender
    evidence = {}
    result = agent._send_text(store, name, CID, "岗位介绍", route="auto" if registration or job_recovery else "opening",
                              recovery_dispatch=job_recovery,
                              capture_recipient=registration, message_id="4", log_fn=MagicMock(), evidence=evidence)
    if change == "no-match":
        agent.win.click.assert_not_called()
    else:
        agent.win.click.assert_called_once_with(162, 150)
    if change in ("none", "expanded-composer", "cleared-draft", "caret", "late-title", "registration", "header-loading",
                  "job-recovery"):
        assert result[0] == "sent"
        agent.win.tap.assert_called_once_with("enter")
    else:
        assert result[0] == "blocked" and evidence["unsent"]
        agent.win.tap.assert_not_called()
        assert agent.win.hotkey.call_count == (2 if change in ("switched-after-paste", "registration-switched") else 1)
        if change in ("stuck", "wrong-chat", "no-match"):
            assert evidence["search_stuck"]


@pytest.mark.parametrize("case", ["exact", "changed", "other", "later", "wrong-id", "switched"])
def test_registration_proof_is_local_and_bound_to_latest_private_turn(client, case):
    agent, store, _ = client
    text = "张小明13800138000"
    store.add(message(1, 100, text="做寒假工"))
    store.add(message(2, 101, text=text))
    store.add(message(3, 102, cid="R:group", sender=ACCOUNT, text="预约 张小明 13800138000"))
    if case == "other":
        store.add(message(4, 103, cid=f"S:{ACCOUNT}_rival", sender="rival", text=text))
    if case == "later":
        store.add(message(4, 103, text="暂时不去了"))
    assert agent._inbound_search_anchor(store, ACCOUNT, CID) == (("4", "暂时不去了") if case == "later" else ("1", "做寒假工"))
    if case == "switched":
        store.account = "different"
    visible = "张小明13800138001" if case == "changed" else "张 小 明 13800138000"
    mid = "1" if case == "wrong-id" else "2"
    assert agent._registration_visible(store, ACCOUNT, CID, mid, visible) is (case == "exact")


@pytest.mark.parametrize("case", ["pair", "single", "reversed", "shared", "wrong-chat", "phone", "different-number"])
def test_registration_context_needs_ordered_unique_fragments_or_exact_number_and_invite(client, case):
    agent, store, _ = client
    first = "这周可以安排面试吗"
    second = "最近一场是下周一中午十二点"
    invite = "面试安排已确定，请发送姓名和手机号"
    store.add(message(1, 101, text=first))
    store.add(message(2, 102, text=second, sender=ACCOUNT))
    store.add(message(3, 103, text=invite, sender=ACCOUNT))
    store.add(message(4, 104, text="张小明13800138000"))
    if case == "shared":
        store.add(message(5, 105, cid="R:group", text=second, sender=ACCOUNT))
    visible = {"single": first, "reversed": second+"\n"+first, "wrong-chat": "别人的聊天记录",
               "phone": invite+"\n张晓明13800138000", "different-number": invite+"\n张晓明13800138001"}.get(
                   case, first[:-1] + "呀\n" + second)
    assert agent._registration_visible(store, ACCOUNT, CID, "4", visible) is (case in ("pair", "phone"))


@pytest.mark.parametrize("change", ["same", "copied", "partial", "outbound", "other-card", "card-after"])
def test_registration_history_can_use_an_earlier_unique_question_on_the_last_line(client, change):
    agent, store, _ = client
    question = "做短期的话招吗"
    store.add(message(0, 99, text="工厂正门".encode(), sender=ACCOUNT, kind=6))
    store.add(message(1, 100, text=question, sender=ACCOUNT if change == "outbound" else PEER))
    store.add(message(2, 101, text="这周可以安排面试吗"))
    store.add(message(3, 102, text="张小明13800138000"))
    if change == "copied":
        store.add(message(4, 103, text=question, cid="R:group", sender=ACCOUNT))
    card = "另一厂区" if change == "other-card" else "工厂正门"
    visible = card + "\n" + (question[:-1] if change == "partial" else question)
    if change == "card-after":
        visible = question + "\n" + card
    assert agent._registration_visible(store, ACCOUNT, CID, "3", visible) is (change == "same")


@pytest.mark.parametrize("case", ["confirmed", "no-text", "changed", "denied", "sent", "newer", "tried", "expired"])
def test_appointment_gap_recovers_only_the_unsubmitted_card(client, monkeypatch, case):
    agent, store, ledger = client
    stamp = int(time.time()) - 55
    row = message(1, stamp, text="好")
    ledger.queue_context(ACCOUNT, "worker")
    ledger.record_incoming(row)
    parts = [{"kind":"text", "body":"明天面试通知"},
             {"kind":"location", "appointment_confirmation":True,
              "card":{"name":"正门","address":"测试地址","lng":113.2,"lat":23.8}}]
    assert ledger.stage_reply_delivery(ACCOUNT, CID, "1", "intent", "trace", "Agent", parts)
    assert ledger.begin_delivery_part(ACCOUNT, CID, "1", 0, time.time())
    assert ledger.confirm_delivery_part(ACCOUNT, CID, "1", 0, CID+":2")
    for _ in range(4 if case == "tried" else 3):
        assert ledger.begin_delivery_part(ACCOUNT, CID, "1", 1, time.time())
        assert ledger.defer_delivery_part(ACCOUNT, CID, "1", 1, time.time()-1, "卡片未提交")
    ledger.close_reply_delivery(ACCOUNT, CID, "1", "回复步骤超过恢复时限或发送条件已变化")
    if case == "expired":
        with ledger._welcome_conn() as db:
            db.execute("UPDATE reply_deliveries SET created_at=created_at-7300")
    history = [(1,stamp,PEER,2,"好")]
    if case != "no-text":
        history.append((2,stamp+5,ACCOUNT,2,"变动" if case == "changed" else "明天面试通知"))
    if case == "sent":
        history.append((3,stamp+7,ACCOUNT,48,b"card"))
    if case == "newer":
        history.append((3,stamp+7,PEER,2,"不去了"))
    monkeypatch.setattr(agent, "_reply_plan_identity", lambda *_:"intent")
    monkeypatch.setattr(agent, "_delivery_history", lambda *_:history)
    monkeypatch.setattr(agent.remote_cfg, "takeover_sessions", set)
    monkeypatch.setattr(agent.remote_cfg, "abandoned_sessions", set)
    monkeypatch.setattr(agent, "_brain", MagicMock())
    agent._brain.appointment_delivery_permission.return_value = "hold" if case == "denied" else "allow"
    assert agent._restore_unsent_appointment(store, CFG, ACCOUNT) is (case == "confirmed")
    assert not agent._restore_unsent_appointment(store, CFG, ACCOUNT)
    if case == "confirmed":
        assert ledger.active_reply_deliveries(ACCOUNT)[0]["step"] == 1


@pytest.mark.parametrize("case", ["eligible", "timeout", "context", "cropped", "expired", "newer", "sent", "changed", "paused", "denied", "attempted"])
def test_unsent_appointment_rechecks_only_latest_registration(client, monkeypatch, case):
    agent, store, ledger = client
    stamp = int(time.time()) - 120
    store.add(message(1, stamp - 1, text="做寒假工"))
    row = message(2, stamp, text="张小明13800138000")
    store.add(row)
    ledger.queue_context(ACCOUNT, "worker")
    assert ledger.record_incoming(row)
    parts = [{"kind": "text", "body": "面试通知"}, {"kind": "location", "appointment_confirmation": True,
              "card": {"name": "正门", "address": "面试点", "lng": 113.2, "lat": 23.8}}]
    assert ledger.stage_reply_delivery(ACCOUNT, CID, "2", "intent", "trace", "Agent", parts)
    attempts = {"timeout": 4, "context": 5, "cropped": 6, "attempted": 7}.get(case, 3)
    if case in ("expired", "cropped"):
        with ledger._welcome_conn() as db:
            db.execute("UPDATE reply_deliveries SET created_at=created_at-?", (7300 if case == "expired" else 4000,))
    for _ in range(attempts):
        assert ledger.begin_delivery_part(ACCOUNT, CID, "2", 0, time.time())
        assert ledger.defer_delivery_part(ACCOUNT, CID, "2", 0, time.time()-1, "未提交")
    ledger.close_reply_delivery(ACCOUNT, CID, "2", "回复步骤超过恢复时限或发送条件已变化")
    if case in ("newer", "sent"):
        store.add(message(3, stamp+1, text="变动", sender=ACCOUNT if case == "sent" else PEER))
    monkeypatch.setattr(agent, "_opening_account_matches", lambda *_: True)
    monkeypatch.setattr(agent, "_reply_plan_identity", lambda *_: "new" if case == "changed" else "intent")
    monkeypatch.setattr(agent, "_delivery_history", lambda *_: store.conversation_rows[1:])
    monkeypatch.setattr(agent.remote_cfg, "takeover_sessions", lambda: {CID} if case == "paused" else set())
    monkeypatch.setattr(agent.remote_cfg, "abandoned_sessions", set)
    monkeypatch.setattr(agent, "_brain", MagicMock())
    agent._brain.appointment_delivery_permission.return_value = "hold" if case == "denied" else "allow"
    eligible = case in ("eligible", "timeout", "context", "cropped")
    assert agent._restore_unsent_appointment(store, CFG, ACCOUNT) is eligible
    assert not agent._restore_unsent_appointment(store, CFG, ACCOUNT)
    assert len(ledger.active_reply_deliveries(ACCOUNT)) == int(eligible)


@pytest.mark.parametrize("first", ["", '{"lines":[]}', "invalid"])
def test_history_preview_rechecks_same_image_only_after_empty_read(client, monkeypatch, first):
    agent, _, _ = client
    screenshot = MagicMock()
    screenshot.grab.return_value = (640, 550, bytes(640 * 550 * 4))
    screenshot.encode_png.return_value = b"frame"
    monkeypatch.setitem(sys.modules, "screenshot", screenshot)
    monkeypatch.setattr(agent.win, "win32gui", MagicMock(), raising=False)
    agent.win.win32gui.GetForegroundWindow.return_value = 1
    match = '{"lines":[{"x":240,"y":140,"height":20,"text":"聊天记录"},{"x":300,"y":200,"height":20,"text":"做寒假工"}]}'
    read = MagicMock(side_effect=[first, match])
    monkeypatch.setattr(agent, "_read_recipient_ocr", read)
    assert agent._history_row(1, "做寒假工") == (None if first else (155, 105))
    assert read.call_count == (1 if first else 2)
    assert all(call.args[0] == (b"frame",) for call in read.call_args_list)


def test_separated_inbound_requires_two_exact_fragments_unique_to_one_message(client):
    agent, store, _ = client
    text = "叉车/普工/焊工"
    store.add(message(1, 100, text=text))
    anchor = agent._inbound_search_anchor(store, ACCOUNT, CID)
    check = agent._visible_inbound_matches
    assert check(store, CID, anchor, "叉 车 / 普 工 / 焊 工")
    assert check(store, CID, anchor, "叉 车 / 昔 工 / 焊 工")
    assert not check(store, CID, anchor, "叉车/昔工\n/焊工")
    assert not check(store, CID, anchor, "叉车/昔工/电工")
    assert not check(store, CID, anchor, "叉车/昔工/焊工吗")
    assert not check(store, CID, ("1", "做寒假工"), "做寒暇工")
    store.add(message(2, 101, sender="rival", cid=f"S:{ACCOUNT}_rival", text="叉车/电工/焊工"))
    assert not check(store, CID, anchor, "叉车/昔工/焊工")


def test_history_result_is_the_exact_chat_preview_not_the_search_box(client):
    agent, _, _ = client
    def row(text, y):
        return {"x": 282, "y": y, "height": 22, "text": text}
    rows = [row("做寒假工", 55), row("聊 天 记 录", 140), row("做 寒 假 工", 250),
            row("进入全局搜索", 370), row("做寒假工", 420)]
    assert agent._history_result(rows, "做寒假工", 940, 1100) == (293, 261)
    assert agent._history_result(rows, "寒假工", 940, 1100) is None
    assert agent._history_result(rows + [row("做寒假工", 310)], "做寒假工", 940, 1100) is None


def test_faint_preview_only_navigates_within_a_single_history_result(client):
    agent, _, _ = client
    width, height = 940, 600
    pixels = bytearray(b"\xff\xff\xff\0" * width * height)
    def highlight(y):
        for row in range(y, y + 18):
            start = (row * width + 286) * 4
            pixels[start:start + 84 * 4] = b"\xfa\xa0\x5b\0" * 84
    lines = [{"text": "做寒假工", "x": 220, "y": 55, "height": 26},
             {"text": "聊 天 记 录", "x": 180, "y": 135, "height": 24},
             {"text": "进入全局搜索", "x": 280, "y": 375, "height": 26}]
    assert agent._history_highlight(lines, pixels, width, "做寒假工") is None
    highlight(250)
    x, y = agent._history_highlight(lines, pixels, width, "做寒假工")
    assert 286 <= x < 370 and 250 <= y < 268
    assert agent._history_highlight(lines[1:], pixels, width, "做寒假工") is None
    assert agent._history_highlight(lines, pixels, width, "不同的词") is None
    assert agent._history_highlight(lines[:-1], pixels, width, "做寒假工") is None
    highlight(308)
    assert agent._history_highlight(lines, pixels, width, "做寒假工") is None


@pytest.mark.parametrize("term,readable", [("做寒假工", False), ("叉车/普工/焊工", True)])
def test_single_preview_above_global_search_when_ocr_omits_heading(client, term, readable):
    agent, _, _ = client
    width, height = 940, 1300
    pixels = bytearray(b"\xff\xff\xff\0" * width * height)
    # Factory desktop, at 2x. OCR lost both the term and the history section label.
    lines = [{"text": "进入全局搜索 更多结果", "x": 284, "y": 379, "height": 25},
             {"text": "查找相关内容", "x": 284, "y": 426, "height": 22}]
    if readable:
        lines.insert(0, {"text": "叉 车 / 昔 工 / 焊 工", "x": 284, "y": 255, "height": 22})
    assert agent._history_highlight(lines, pixels, width, term) is None
    for y in range(254, 274):
        start = (y * width + 284) * 4
        pixels[start:start + len(term) * 80] = b"\xfc\xb0\x6c\0" * (len(term) * 20)
    point = agent._history_highlight(lines, pixels, width, term)
    assert point and 284 <= point[0] < 284 + len(term) * 20 and 254 <= point[1] < 274
    assert agent._history_highlight(lines[:-1], pixels, width, term) is None
    assert agent._history_highlight(lines + [lines[-2]], pixels, width, term) is None
    for line in lines[-2:]:
        line["y"] += 124  # a second conversation row
    assert agent._history_highlight(lines, pixels, width, term) is None


@pytest.mark.parametrize("case", ["short", "same-text", "no-badge", "stale", "wrong-peer", "milliseconds",
                                  "missing-time", "missing-row", "greeting", "duplicate-greeting", "same-minute"])
def test_unread_preview_selects_only_one_current_row(client, monkeypatch, case):
    import json

    agent, store, _ = client
    now = int(time.time())
    monkeypatch.setattr(agent.time, "time", lambda: now)
    incoming = "我已经添加了你，现在我们可以开始聊天了。" if "greeting" in case else "您好"
    store.add(message(1, now, sender="other" if case == "wrong-peer" else PEER, text=incoming))
    store.session_rows = [{"id": CID, "last_time": now * 1000 if case == "milliseconds" else now}]
    if case == "missing-time":
        store.session_rows[0]["last_time"] = 0
    if case == "missing-row":
        store.session_rows.clear()
    if case == "same-minute":
        store.session_rows.append({"id": "other", "last_time": now})
    screenshot = MagicMock()
    screenshot.grab.return_value = (1024, 700, bytes(1024 * 700 * 4))
    monkeypatch.setitem(sys.modules, "screenshot", screenshot)
    monkeypatch.setattr(agent.win, "win32gui", MagicMock(), raising=False)
    agent.win.win32gui.GetForegroundWindow.return_value = 1
    monkeypatch.setattr(agent, "_chat_pane_left", lambda *_: 292)
    badges = [(110, 164)] if case == "no-badge" else [(110, 100), (110, 164)]
    monkeypatch.setattr(agent, "_unread_badges", lambda *_: badges)
    lines = [{"y": 254, "text": "您 好" if case != "stale" else "您好呀"}]
    if case == "same-text":
        lines.append({"y": 380, "text": "您好"})
    if case in ("milliseconds", "missing-time", "missing-row", "same-minute"):
        lines = [{"y": 254, "text": "刚刚"}]
    if "greeting" in case:
        lines = [{"y": 254, "text": "我 已 经 添 加 了 你，..."}]
        if case == "duplicate-greeting":
            lines.append({"y": 384, "text": "我已经添加了你…"})
    monkeypatch.setattr(agent, "_read_recipient_ocr", lambda *args, **kw: json.dumps({"lines": lines}))
    cursors = {CID: (1, 1, 1), "other": (1, 1, 2)}
    result = agent._unread_row(store, CID, cursors, 1)
    assert result == ((170, 114) if case in ("short", "milliseconds", "missing-time", "missing-row", "greeting") else None)


@pytest.mark.parametrize("case", ["time", "pinned", "missing-private", "same-minute", "wrong-peer", "offscreen"])
def test_rank_listed_unreads_by_live_messages_with_hidden_notification(client, monkeypatch, case):
    agent, store, _ = client
    now = int(time.time()) // 60 * 60
    other = f"S:{ACCOUNT}_other"
    store.add(message(1, now - 7200, sender="other" if case == "wrong-peer" else PEER, text="你好"))
    store.add(message(2, now - (7199 if case == "same-minute" else 3800), cid=other, sender="other", text="你好"))
    store.session_rows = [{"id": CID, "last_time": 0, "sticked": case == "pinned"},
                          {"id": other, "last_time": 0}, {"id": "M:notice", "last_time": (now - 5400) * 1000}]
    cursors = {k: (1, 1, 1) for k in (CID, other, "M:notice", "S:self_account_hidden" if case == "missing-private" else "E:hidden")}
    screenshot = MagicMock()
    screenshot.grab.return_value = (1024, 700, bytes(1024 * 700 * 4))
    monkeypatch.setitem(sys.modules, "screenshot", screenshot)
    monkeypatch.setattr(agent.win, "win32gui", MagicMock(), raising=False)
    agent.win.win32gui.GetForegroundWindow.return_value = 1
    monkeypatch.setattr(agent, "_chat_pane_left", lambda *_: 292)
    badges = [(110, 140), (110, 204), (110, 268)]
    monkeypatch.setattr(agent, "_unread_badges", lambda *_: badges[:2] if case == "offscreen" else badges)
    monkeypatch.setattr(agent, "_read_recipient_ocr", lambda *a, **kw: None)
    assert agent._unread_row(store, CID, cursors, 1) == {"time": (170, 282), "pinned": (170, 154)}.get(case)


@pytest.mark.parametrize("case", ["single", "another-private", "two-badges", "wrong-author", "stale"])
def test_one_unread_private_greeting_among_system_notifications(client, monkeypatch, case):
    agent, store, _ = client
    now = int(time.time())
    stamp = now - (90000 if case == "stale" else 160)
    store.add(message(1, stamp, text="我已经添加了你，现在我们可以开始聊天了。",
                      sender="other" if case == "wrong-author" else PEER))
    store.session_rows = [{"id": CID, "last_time": stamp}, {"id": "E:checkin", "last_time": now}]
    cursors = {CID: (1, 1, 1), "E:checkin": (1, 1, 1), "M:mail": (1, 1, 1)}
    if case == "another-private":
        cursors[f"S:{ACCOUNT}_second"] = (1, 1, 1)
    screenshot = MagicMock()
    screenshot.grab.return_value = (810, 640, b"")
    monkeypatch.setitem(sys.modules, "screenshot", screenshot)
    monkeypatch.setattr(agent.win, "win32gui", MagicMock(), raising=False)
    agent.win.win32gui.GetForegroundWindow.return_value = 1
    monkeypatch.setattr(agent, "_chat_pane_left", lambda *_: 292)
    badges = [(110, 100), (110, 164)] if case == "two-badges" else [(110, 100)]
    monkeypatch.setattr(agent, "_unread_badges", lambda *_: badges)
    monkeypatch.setattr(agent, "_unread_time_row", lambda *_: None)
    monkeypatch.setattr(agent, "_unread_preview_row", lambda *_: None)
    assert agent._unread_row(store, CID, cursors, 1) == ((170, 114) if case == "single" else None)


@pytest.mark.parametrize("case", ["ok", "another", "outbound", "old", "no-row", "followup"])
def test_direct_unread_greeting_uses_message_time_when_newer_event_is_system(client, monkeypatch, case):
    agent, store, _ = client
    now = int(time.time())
    store.session_rows = [{"id": CID, "last_time": 0}, {"id": "E:checkin", "last_time": 0}]
    store.add(message(1, now - 5000 if case == "old" else now - 100, text="我已经添加了你，现在我们可以开始聊天了。"))
    store.add(message(2, now - 100, sender="sys", text="", kind=1011))
    if case == "followup":
        store.add(message(3, now - 60, text="你好，请问一下这边是什么类型的厂"))
    if case == "outbound":
        store.add(message(3, now - 99, sender=ACCOUNT, text="已经发送"))
    cursors = {CID: (1, 2, 1), "E:checkin": (1, 2, 3), "M:mail": (1, 2, 3)}
    if case == "another":
        cursors[f"S:{ACCOUNT}_another"] = (1, 2, 1)
    shot = MagicMock()
    shot.grab.return_value = (810, 640, b"")
    monkeypatch.setitem(sys.modules, "screenshot", shot)
    monkeypatch.setattr(agent.win, "win32gui", MagicMock(), raising=False)
    agent.win.win32gui.GetForegroundWindow.return_value = 1
    monkeypatch.setattr(agent, "_chat_pane_left", lambda *_: 292)
    monkeypatch.setattr(agent, "_unread_badges", lambda *_: [] if case == "no-row" else [(110, 78), (110, 204)])
    monkeypatch.setattr(agent, "_unread_time_row", lambda *_: None)
    monkeypatch.setattr(agent, "_unread_preview_row", lambda *_: None)
    assert agent._unread_row(store, CID, cursors, 1) == ((170, 92) if case in ("ok", "followup") else None)


def test_only_unique_minute_can_locate_an_unread_badge_in_partial_list(client, monkeypatch):
    agent, _, _ = client
    stamp = int(time.time()) // 60 * 60
    stamp_text = time.strftime("%H:%M", time.localtime(stamp))
    screenshot = MagicMock()
    screenshot.grab.return_value = (800, 400, bytes(800 * 400 * 4))
    monkeypatch.setitem(sys.modules, "screenshot", screenshot)
    monkeypatch.setattr(agent.win, "win32gui", MagicMock(), raising=False)
    agent.win.win32gui.GetForegroundWindow.return_value = 1
    monkeypatch.setattr(agent, "_read_recipient_ocr", lambda *a, **kw:
                        '{"lines":[{"text":"' + stamp_text + '","y":208}]}')
    rows = [(False, stamp, CID), (False, stamp - 120, "rival")]
    assert agent._unread_time_row(rows, CID, [], 1, 292) == (116, 104)
    assert agent._unread_time_row(rows, CID, [(110, 100)], 1, 292) == (110, 100)
    assert agent._unread_time_row(rows, CID, [(110, 170)], 1, 292) is None
    rows.append((False, stamp + 1, "another"))
    assert agent._unread_time_row(rows, CID, [(110, 100)], 1, 292) is None


@pytest.mark.parametrize("label,age", [("刚刚", 14), ("1 分钟前", 86), ("18分钟前", 1083),
                                       ("13 分 # 萌", 790), ("18 分 ． 钟 有", 1090), ("clock", 3000)])
def test_unread_preview_time_below_badge(client, monkeypatch, label, age):
    import json

    agent, _, _ = client
    now = int(time.time())
    monkeypatch.setattr(agent.time, "time", lambda: now)
    stamp = now - age
    if label == "clock":
        label = time.strftime("%H:%M", time.localtime(stamp))
    screenshot = MagicMock()
    screenshot.grab.return_value = (800, 560, bytes(800 * 560 * 4))
    monkeypatch.setitem(sys.modules, "screenshot", screenshot)
    monkeypatch.setattr(agent.win, "win32gui", MagicMock(), raising=False)
    agent.win.win32gui.GetForegroundWindow.return_value = 1
    lines = [{"text": label, "y": 256}]
    monkeypatch.setattr(agent, "_read_recipient_ocr", lambda *a, **kw: json.dumps({"lines": lines}))
    rows = [(False, stamp, CID), (False, stamp - 150, "other")]
    badges = [(110, 100), (110, 164)]
    assert agent._unread_time_row(rows, CID, badges, 1, 292) == (110, 100)
    if "#" in label:
        assert agent._unread_time_row(rows, CID, [], 1, 292) is None
    lines.append({"text": label, "y": 384})
    assert agent._unread_time_row(rows, CID, badges, 1, 292) is None
    lines.pop()
    rows.append((False, stamp, "duplicate"))
    assert agent._unread_time_row(rows, CID, badges, 1, 292) is None


@pytest.mark.parametrize("heading_visible", [True, False])
def test_single_row_can_be_located_by_both_lines_of_the_footer_and_avatar(client, heading_visible):
    agent, _, _ = client
    width = 610
    pixels = bytearray(b"\xff\xff\xff\0" * width * 540)
    lines = [{"text": "做 寒 假 工 ×", "x": 177, "y": 61, "height": 26},
             {"text": "昵称", "x": 302, "y": 212, "height": 24},
             {"text": "进入全局搜索", "x": 284, "y": 379, "height": 24},
             {"text": "查找聊天消息", "x": 284, "y": 426, "height": 23}]
    if heading_visible:
        lines.append({"text": "聊天记录", "x": 177, "y": 142, "height": 25})
    for y in range(202, 280):
        offset = (y * width + 181) * 4
        pixels[offset:offset + 76 * 4] = b"\x46\x72\x96\0" * 76
    point = agent._single_history_avatar(lines, pixels, width)
    assert point and 180 <= point[0] <= 255 and 205 <= point[1] <= 277
    lines[2]["y"] += 125
    assert agent._single_history_avatar(lines, pixels, width) is None


def test_history_single_row_requires_one_avatar_and_the_history_section(client):
    agent, _, _ = client
    width, height = 940, 560
    pixels = bytearray(b"\xff\xff\xff\0" * width * height)
    lines = [{"text": "做 寒 假 工", "x": 229, "y": 58, "height": 52},
             {"text": "聊 天 记 录", "x": 185, "y": 134, "height": 43},
             {"text": "思 工", "x": 301, "y": 247, "height": 22},
             {"text": "进 入 全 局 搜 索", "x": 277, "y": 382, "height": 51}]
    assert agent._single_history_avatar(lines, pixels, width) is None
    for y in range(200, 278):
        offset = (y * width + 180) * 4
        pixels[offset:offset + 80 * 4] = b"\x53\x80\x66\0" * 80
    x, y = agent._single_history_avatar(lines, pixels, width)
    assert 180 <= x < 260 and 200 <= y < 278
    assert agent._single_history_avatar(lines[2:], pixels, width) is None
    lines[-1]["y"] += 150
    assert agent._single_history_avatar(lines, pixels, width) is None


@pytest.mark.parametrize("case", ["held", "unread", "sent", "paused", "newer", "duplicate", "unknown", "before-enter"])
def test_retry_verified_chat_once_after_an_unopened_history_result(client, tmp_path, monkeypatch, case):
    agent, store, ledger = client
    now = int(time.time())
    store.names = {PEER: "甚"}
    row = message(1, now - 6000, text="叉车/普工/焊工")
    row["conv_name"] = "甚"
    if case == "unread":
        row["conv_name"] = store.names[PEER] = "。"
        row["text"] = "你好"
        monkeypatch.setattr(agent.recipient_locator, "unread_targets", lambda *_: {CID})
    store.add(row)
    assert agent._inbound_search_anchor(store, ACCOUNT, CID) == (None if case == "unread" else ("1", row["text"]))
    ledger.queue_context(ACCOUNT, "before")
    assert ledger.record_incoming(row)
    error = agent._RECIPIENT_BLOCKED if case == "before-enter" else agent._AMBIGUOUS_RECIPIENT
    assert ledger.mark_recipient_blocked("1", CID, error)
    if case == "sent":
        store.add(message(2, now - 600, sender=ACCOUNT, text="开场"))
    elif case == "newer":
        store.add(message(2, now - 60, text="不了"))
    elif case == "paused":
        with ledger._welcome_conn() as db:
            db.execute("INSERT INTO reply_queue_overrides VALUES (?,?,1,1,0)", (ACCOUNT, CID))
    elif case == "duplicate":
        store.add(message(2, now - 60, cid=f"S:{ACCOUNT}_other", sender="other", text=row["text"]))
    elif case == "unknown":
        ledger.mark_unknown("1", CID, "需要复核", "开场", "正文")
    monkeypatch.setattr(agent, "_opening_account_matches", lambda *_: True)
    monkeypatch.setattr(agent, "wal_signature", lambda *_: "current")
    monkeypatch.setattr(agent.remote_cfg, "takeover_sessions", set)
    monkeypatch.setattr(agent.remote_cfg, "abandoned_sessions", set)
    assert agent._restore_history_search(store, CFG, ACCOUNT, now - 86400) == (case in ("held", "unread", "before-enter"))
    if case in ("held", "unread", "before-enter"):
        assert ledger.pending()[0]["last_step"] == "catchup-queued"
        assert ledger.mark_recipient_blocked("1", CID, agent._STUCK_SEARCH)
        ledger = load_reply_store(tmp_path / "reply.db")
        ledger.queue_context(ACCOUNT, "after")
        monkeypatch.setattr(agent, "rlog", ledger)
        assert not agent._restore_history_search(store, CFG, ACCOUNT, now - 86400)
        assert not ledger.pending()


@pytest.mark.parametrize("case", ["untouched", "reply", "newer", "other-request", "no-anchor", "paused"])
def test_latest_media_request_can_retry_once_after_pre_send_search_failure(client, monkeypatch, case):
    agent, store, ledger = client
    now = int(time.time())
    row = message(3, now - 300, text="工资多少" if case == "other-request" else "视频发一下")
    row["conv_name"] = "。"
    store.names = {PEER: "。", "rival": "。"}
    store.add(message(1, now - 400, text="有干活的视频吗"))
    store.add(message(2, now - 360, sender=ACCOUNT, text="岗位说明"))
    store.add(row)
    ledger.queue_context(ACCOUNT, "before")
    assert ledger.record_incoming(row)
    assert ledger.mark_recipient_blocked("3", CID, agent._STUCK_SEARCH)
    monkeypatch.setattr(agent, "_recipient_search_choice", lambda *args, **kw: ("。", "。", False))
    monkeypatch.setattr(agent, "_opening_account_matches", lambda *_: True)
    monkeypatch.setattr(agent, "wal_signature", lambda *_: "current")
    monkeypatch.setattr(agent.remote_cfg, "takeover_sessions", lambda: {CID} if case == "paused" else set())
    monkeypatch.setattr(agent.remote_cfg, "abandoned_sessions", set)
    monkeypatch.setattr(agent, "_flow_store", lambda: {})
    if case == "no-anchor":
        monkeypatch.setattr(agent, "_inbound_search_anchor", lambda *_: None)
    if case in ("reply", "newer"):
        store.add(message(4, now - 100, sender=ACCOUNT if case == "reply" else PEER, text="收到"))
    agent._restore_catchup(store, CFG, ACCOUNT)
    assert bool(ledger.pending()) == (case == "untouched")
    if case == "untouched":
        assert ledger.mark_recipient_blocked("3", CID, agent._STUCK_SEARCH)
        agent._restore_catchup(store, CFG, ACCOUNT)
        assert not ledger.pending()


@pytest.mark.parametrize("case", ["expired", "legacy", "attempted", "newer", "answered", "paused", "unknown", "not-media"])
def test_expired_media_catchup_never_replays_a_started_plan(client, monkeypatch, case):
    agent, store, ledger = client
    now = int(time.time())
    row = message(3, now - 3600, text="视频发一下")
    row["conv_name"] = "。"
    store.names = {PEER: "。", "rival": "。"}
    store.add(message(1, now - 4100, text="有干活的视频吗"))
    store.add(message(2, now - 3900, sender=ACCOUNT, text="岗位说明"))
    store.add(row)
    ledger.queue_context(ACCOUNT, "before")
    assert ledger.record_incoming(row)
    response = {"ok": True, "reply": "旧说明", "medias": [] if case == "not-media" else [["video", "clip.mp4"]]}
    ledger.save_reply_plan(CID, "3", "old", response)
    assert ledger.mark_recipient_blocked("3", CID, agent._STUCK_SEARCH)
    with ledger._welcome_conn() as db:
        db.execute("UPDATE reply_plans SET created_at=?,attempted=?", (now - 3500, int(case == "attempted")))
    if case != "expired":
        if case != "attempted":
            assert ledger.queue_catchup(ACCOUNT, CID, "3", now - 86400)
        ledger.mark_held("3", CID, "Agent 暂停，待人工处理：ValueError: 待发计划的配置、来信或有效期已变化，请核对后处理")
    if case in ("answered", "newer"):
        store.add(message(4, now - 100, sender=ACCOUNT if case == "answered" else PEER, text="已处理"))
    if case == "unknown":
        ledger.mark_unknown("3", CID, "落点未知")
    monkeypatch.setattr(agent, "_recipient_search_choice", lambda *args, **kw: ("。", "。", False))
    monkeypatch.setattr(agent, "_opening_account_matches", lambda *_: True)
    monkeypatch.setattr(agent, "wal_signature", lambda *_: "stable")
    monkeypatch.setattr(agent.remote_cfg, "takeover_sessions", lambda: {CID} if case == "paused" else set())
    monkeypatch.setattr(agent.remote_cfg, "abandoned_sessions", set)
    monkeypatch.setattr(agent, "_flow_store", lambda: {})
    agent._restore_catchup(store, CFG, ACCOUNT)
    assert bool(ledger.pending()) == (case in ("expired", "legacy"))
    if ledger.pending():
        assert ledger.load_reply_plan(CID, "3", "current") is None
        assert ledger.mark_recipient_blocked("3", CID, agent._STUCK_SEARCH)
        agent._restore_catchup(store, CFG, ACCOUNT)
        assert not ledger.pending()
    else:
        with ledger._welcome_conn() as db:
            assert db.execute("SELECT count(*) FROM reply_plans").fetchone()[0] == 1


@pytest.mark.parametrize("text", ["我已经添加了你，现在我们可以开始聊天了。", "我是boss上联系的"])
def test_unread_time_recovery_only_once_after_clock_becomes_visible(client, monkeypatch, tmp_path, text):
    agent, store, ledger = client
    now = int(time.time())
    row = message(1, now - 20, text=text)
    row["conv_name"] = "   "
    store.names = {PEER: row["conv_name"]}
    store.add(row)
    ledger.queue_context(ACCOUNT, "before")
    assert ledger.record_incoming(row)
    monkeypatch.setattr(agent.recipient_locator, "unread_targets", lambda *_: {CID})
    monkeypatch.setattr(agent, "_opening_account_matches", lambda *_: True)
    monkeypatch.setattr(agent, "wal_signature", lambda *_: "current")
    monkeypatch.setattr(agent.remote_cfg, "takeover_sessions", set)
    monkeypatch.setattr(agent.remote_cfg, "abandoned_sessions", set)
    assert ledger.mark_recipient_blocked("1", CID, agent._AMBIGUOUS_RECIPIENT)
    assert agent._restore_history_search(store, CFG, ACCOUNT, now - 86400)
    assert ledger.mark_recipient_blocked("1", CID, agent._AMBIGUOUS_RECIPIENT)
    assert not agent._restore_history_search(store, CFG, ACCOUNT, now - 86400)
    monkeypatch.setattr(agent.time, "time", lambda: now + (180 if "boss" in text else 1900))
    assert agent._restore_history_search(store, CFG, ACCOUNT, now - 86400)
    assert ledger.mark_recipient_blocked("1", CID, agent._AMBIGUOUS_RECIPIENT)
    ledger = load_reply_store(tmp_path / "reply.db")
    ledger.queue_context(ACCOUNT, "after")
    monkeypatch.setattr(agent, "rlog", ledger)
    assert not agent._restore_history_search(store, CFG, ACCOUNT, now - 86400)


@pytest.mark.parametrize("case", ["dot", "emoji", "takeover", "answered", "read", "new-message", "session-id"])
def test_retry_unanswered_unread_by_message_order_only_once(client, monkeypatch, tmp_path, case):
    agent, store, ledger = client
    now = int(time.time())
    row = message(1, now - 4000, text="你好" if case == "dot" else "你好，请问一下这边是什么类型的厂")
    row["conv_name"] = CID if case == "session-id" else "." if case == "dot" else "🍊"
    store.names = {PEER: row["conv_name"]}
    store.add(row)
    ledger.queue_context(ACCOUNT, "first")
    assert ledger.record_incoming(row)
    monkeypatch.setattr(agent.recipient_locator, "unread_targets", lambda *_: {CID})
    monkeypatch.setattr(agent, "_opening_account_matches", lambda *_: True)
    monkeypatch.setattr(agent, "wal_signature", lambda *_: "current")
    monkeypatch.setattr(agent.remote_cfg, "takeover_sessions", set)
    monkeypatch.setattr(agent.remote_cfg, "abandoned_sessions", set)
    reason = agent._AMBIGUOUS_RECIPIENT if case == "dot" else agent._STUCK_SEARCH
    assert ledger.mark_recipient_blocked("1", CID, reason)
    assert agent._restore_history_search(store, CFG, ACCOUNT, now - 86400)
    assert ledger.mark_recipient_blocked("1", CID, reason)
    if case == "dot":
        monkeypatch.setattr(agent.time, "time", lambda: now + 180)
        assert agent._restore_history_search(store, CFG, ACCOUNT, now - 86400)
        assert ledger.mark_recipient_blocked("1", CID, reason)
    if case == "answered":
        store.add(message(2, now, sender=ACCOUNT, text="招聘信息"))
    if case == "new-message":
        store.add(message(2, now, text="改天吧"))
    if case == "takeover":
        monkeypatch.setattr(agent.remote_cfg, "takeover_sessions", lambda: {CID})
    if case == "read":
        monkeypatch.setattr(agent.recipient_locator, "unread_targets", lambda *_: set())
    monkeypatch.setattr(agent.time, "time", lambda: now + 400)
    allowed = case in ("dot", "emoji", "session-id")
    assert agent._restore_history_search(store, CFG, ACCOUNT, now - 86400) == allowed
    if allowed:
        assert ledger.mark_recipient_blocked("1", CID, reason)
        restarted = load_reply_store(tmp_path / "reply.db")
        restarted.queue_context(ACCOUNT, "after")
        monkeypatch.setattr(agent, "rlog", restarted)
        monkeypatch.setattr(agent.time, "time", lambda: now + 700)
        assert not agent._restore_history_search(store, CFG, ACCOUNT, now - 86400)
        monkeypatch.setattr(agent, "_recipient_search_field", lambda: (1, b""))
        monkeypatch.setattr(agent.recipient_locator, "cursor_snapshot", lambda *_: {CID: (1, 2, 1)})
        monkeypatch.setattr(agent, "_unread_row", lambda *_: (170, 150))
        monkeypatch.setattr(agent.time, "monotonic", lambda: now + 800)
        assert agent._restore_history_search(store, CFG, ACCOUNT, now - 86400)
        assert restarted.mark_recipient_blocked("1", CID, reason)
        monkeypatch.setattr(agent.time, "time", lambda: now + 1000)
        assert not agent._restore_history_search(store, CFG, ACCOUNT, now - 86400)


@pytest.mark.parametrize("case", ["question", "answered", "other", "newer", "paused", "attempted", "no-card", "unknown"])
def test_question_after_opening_restores_only_the_unsent_answer(client, monkeypatch, case):
    agent, store, ledger = client
    now = int(time.time())
    question = "你好，请问一下这边是什么类型的厂"
    row = message(1, now - 3600, text=question)
    row["conv_name"] = "🍊"
    store.add(row)
    store.add(message(2, now - 200, sender=ACCOUNT, text="招聘正文"))
    store.add(message(3, now - 195, sender=ACCOUNT, kind=6, text="位置"))
    ledger.queue_context(ACCOUNT, "before")
    assert ledger.record_incoming(row)
    cards = [] if case == "no-card" else [(2, "v1", now, "sent", CID + ":3")]
    ledger.record_opening_evidence(CID, CID + ":2", "1", 1, "招聘正文", cards)
    response = {"ok": True, "reply": "岗位解答", "parts": ["岗位解答"], "medias": []}
    ledger.save_reply_plan(CID, "1", "old", response)
    assert ledger.mark_recipient_blocked("1", CID, agent._STUCK_SEARCH)
    with ledger._welcome_conn() as db:
        db.execute("UPDATE reply_log SET scene='Agent' WHERE message_id='1'")
        db.execute("UPDATE reply_plans SET attempted=?", (int(case == "attempted"),))
    if case in ("answered", "newer"):
        store.add(message(4, now - 90, sender=ACCOUNT if case == "answered" else PEER, text="已处理"))
    if case == "unknown":
        ledger.mark_unknown("1", CID, "回执不确定")
    if case == "other":
        store.add(message(5, now - 80, cid=f"S:{ACCOUNT}_other", sender="other", text=question.replace("，", ",")))
    monkeypatch.setattr(agent, "_opening_account_matches", lambda *_: True)
    monkeypatch.setattr(agent, "wal_signature", lambda *_: "stable")
    monkeypatch.setattr(agent.remote_cfg, "takeover_sessions", lambda: {CID} if case == "paused" else set())
    monkeypatch.setattr(agent.remote_cfg, "abandoned_sessions", set)
    monkeypatch.setattr(agent, "_flow_store", lambda: {})
    anchor = ("1", question)
    assert agent._visible_inbound_matches(store, CID, anchor, question.replace("，", ",")) == (case != "other")
    assert not agent._visible_inbound_matches(store, CID, anchor, question + "\n" + question)
    assert not agent._visible_inbound_matches(store, CID, anchor, question.replace("厂", "店"))
    agent._restore_catchup(store, CFG, ACCOUNT)
    expected = [("1", "catchup-after-opening")] if case == "question" else []
    assert [(r["message_id"], r["last_step"]) for r in ledger.pending()] == expected
    if expected:
        assert ledger.mark_recipient_blocked("1", CID, agent._STUCK_SEARCH)
        ledger.save_reply_plan(CID, "1", "again", response)
        agent._restore_catchup(store, CFG, ACCOUNT)
        assert not ledger.pending()


@pytest.mark.parametrize("case", ["match", "old-duplicate", "collision", "new-turn", "wrong-reply",
                                  "wrong-clock", "wrong-question", "wrong-account", "same-outgoing"])
def test_repeated_job_question_uses_its_original_clock_and_outbound(client, monkeypatch, case):
    agent, store, _ = client
    start = int(time.mktime((*time.localtime()[:3], 17, 44, 28, 0, 0, -1)))
    monkeypatch.setattr(agent.time, "time", lambda: start + 7200)
    question = "流水线还是？"
    answer = "我这边是负责招聘的，来厂里会带你先进车间看一下岗位。"
    store.add(message(1, start - 1350, sender=ACCOUNT, text=answer))
    store.add(message(2, start, text=question))
    if case in ("old-duplicate", "collision", "same-outgoing"):
        store.add(message(3, start + 1 if case == "collision" else start - 86400,
                          cid=f"S:{ACCOUNT}_rival", sender="rival", text=answer if case == "same-outgoing" else question))
    if case == "new-turn":
        store.add(message(4, start + 55, text="算了"))
    key = agent._timed_job_question(store, "other" if case == "wrong-account" else ACCOUNT, CID, "2")
    if case in ("new-turn", "collision", "wrong-account"):
        assert key is None
        return
    assert key
    clock = "17:45" if case == "wrong-clock" else "17:44"
    if case == "wrong-reply":
        answer = "这是另一位工人的历史对话。"
    if case == "wrong-question":
        question = "什么流水线"
    assert agent._visible_timed_question(store, CID, key, f"{answer}\n{clock}\n{question}") == (
        case in ("match", "old-duplicate"))
    if case == "match":
        monkeypatch.setattr(agent, "_read_recipient_ocr", lambda *args, **kwargs: "17:44")
        clipped = f"{answer}\n1744\n{question}"
        assert agent._visible_timed_question(store, CID, key, clipped, b"frame", lambda: True)
        assert not agent._visible_timed_question(store, CID, key, clipped, b"frame", lambda: False)
        assert not agent._visible_timed_question(store, CID, key, clipped.replace("1744", "1743"), b"frame", lambda: True)


@pytest.mark.parametrize("case", ["short", "long", "shared", "sent", "later", "paused", "unread", "unknown",
                                  "started", "personal", "partial", "wrong-account"])
def test_read_followup_needs_latest_unique_question_and_confirmed_opening(client, monkeypatch, case):
    agent, store, ledger = client
    store.names = {PEER: "📸"}
    now = int(time.time())
    question = "流水线还是？" if case == "short" else "我好像去看过这个厂，都是站着的，有坐着的吗"
    if case == "personal":
        question = "我叫张小明，电话是，能安排坐班吗"
    term = "流水线还是" if case == "short" else "我好像去看过这个厂"
    store.add(message(1, now - 3000, sender=ACCOUNT, text="岗位介绍"))
    store.add(message(2, now - 2990, sender=ACCOUNT, kind=6, text="位置"))
    row = message(3, now - 1200, text=question)
    row["conv_name"] = "📸"
    store.add(row)
    ledger.queue_context(ACCOUNT, "before")
    assert ledger.record_incoming(row)
    cards = [] if case == "partial" else [(2, "v1", now - 2990, "sent", CID + ":2")]
    ledger.record_opening_evidence(CID, CID + ":1", "0", 1, "岗位介绍", cards)
    ledger.save_reply_plan(CID, "3", "old", {"ok": True, "reply": "答复", "parts": ["答复"], "medias": []})
    assert ledger.mark_recipient_blocked("3", CID, agent._AMBIGUOUS_RECIPIENT)
    with ledger._welcome_conn() as db:
        db.execute("UPDATE reply_log SET scene='Agent'")
        db.execute("UPDATE reply_plans SET created_at=?,attempted=?", (now - 1100, int(case == "started")))
        db.execute("UPDATE reply_log SET replied_at=?", (now - 1100,))
    if case == "shared":
        store.add(message(4, now - 800, cid=f"S:{ACCOUNT}_other", sender="other", text=term))
    if case in ("sent", "later"):
        store.add(message(4, now - 800, sender=ACCOUNT if case == "sent" else PEER, text="新的消息"))
    if case == "unknown":
        ledger.mark_unknown("3", CID, "待核验")
    monkeypatch.setattr(agent, "_opening_account_matches", lambda *_: case != "wrong-account")
    monkeypatch.setattr(agent, "wal_signature", lambda *_: "stable")
    monkeypatch.setattr(agent.remote_cfg, "takeover_sessions", lambda: {CID} if case == "paused" else set())
    monkeypatch.setattr(agent.remote_cfg, "abandoned_sessions", set)
    monkeypatch.setattr(agent.recipient_locator, "cursor_snapshot", lambda *_: {CID: (3, 3, int(case == "unread"))})
    monkeypatch.setattr(agent, "_flow_store", lambda: {})
    if case in ("short", "long"):
        anchor = agent._inbound_search_anchor(store, ACCOUNT, CID)
        assert anchor == ("3", term)
        assert agent._visible_inbound_matches(store, CID, anchor, question.replace("，", ","))
        if case == "long":
            assert not agent._visible_inbound_matches(store, CID, anchor, term)
            assert not agent._visible_inbound_matches(store, CID, anchor, question.replace("坐", "睡"))
            assert agent._visible_inbound_matches(store, CID, anchor, question.replace("，", "，、") + "？")
            assert not agent._visible_inbound_matches(store, CID, anchor, "他问" + question)
            assert not agent._visible_inbound_matches(store, CID, anchor, question + "\n" + question)
            assert agent._same_job_clauses(store, CID, anchor, "上文\n" + question.replace("，", "·"))
            assert not agent._same_job_clauses(store, CID, anchor, question.replace("坐", "睡"))
            assert not agent._same_job_clauses(store, CID, anchor, question + "\n" + question)
            missed = question.replace("好像", "像")
            assert agent._same_job_clauses(store, CID, anchor, missed)
            assert not agent._same_job_clauses(store, CID, anchor, missed.replace("站", "坐"))
            assert not agent._same_job_clauses(store, CID, anchor, question.replace("好像", "可能"))
            assert not agent._same_job_clauses(store, CID, anchor, missed + "\n" + missed)
            store.add(message(5, now - 600, cid=f"S:{ACCOUNT}_other", sender="other",
                              text="他已经去过了，都是站着的，有坐着的吗"))
            assert not agent._same_job_clauses(store, CID, anchor, missed)
    agent._restore_catchup(store, CFG, ACCOUNT)
    expected = [("3", "catchup-queued")] if case in ("short", "long") else []
    assert [(r["message_id"], r["last_step"]) for r in ledger.pending()] == expected
    if expected:
        assert ledger.mark_recipient_blocked("3", CID, agent._AMBIGUOUS_RECIPIENT)
        ledger.save_reply_plan(CID, "3", "fresh", {"ok": True, "parts": ["答复"], "medias": []})
        agent._restore_catchup(store, CFG, ACCOUNT)
        assert not ledger.pending()


@pytest.mark.parametrize("case", ["match", "minute-conflict", "same-answer", "changed-ack", "wrong-clock",
                                  "newer", "old", "unknown", "takeover", "sent", "no-candidate"])
def test_read_returning_greeting_requires_its_own_acknowledged_answer(client, monkeypatch, tmp_path, case):
    agent, store, ledger = client
    stamp = int(time.mktime((*time.localtime()[:3], 12, 8, 24, 0, 0, -1)))
    now = stamp + 6 * 3600
    monkeypatch.setattr(agent.time, "time", lambda: now)
    store.names = {PEER: "兴"}
    prior = stamp - (8 if case == "old" else 2) * 86400
    answer = "过来面试的时候请带好身份证原件，到正大门再联系我。"
    draft = "你好，请问还有什么想了解的？"
    store.add(message(1, prior - 60, sender=ACCOUNT, text="招聘正文"))
    store.add(message(2, prior - 55, sender=ACCOUNT, kind=6, text="位置"))
    store.add(message(3, prior, sender=ACCOUNT, text=answer))
    store.add(message(4, prior + 120, text="不了" if case == "changed-ack" else "好的"))
    row = message(5, stamp, text="你好")
    store.add(row)
    if case in ("minute-conflict", "same-answer"):
        store.add(message(6, stamp if case == "minute-conflict" else prior - 1,
                          sender=ACCOUNT, cid=f"S:{ACCOUNT}_other", text=answer))
    if case in ("newer", "sent"):
        store.add(message(7, stamp + 300, sender=ACCOUNT if case == "sent" else PEER, text=draft))
    pair = agent._timed_job_question(store, ACCOUNT, CID, "5")
    if case in ("newer", "sent", "minute-conflict", "old", "changed-ack"):
        assert pair is None
    else:
        assert pair
        clock = "12:09" if case == "wrong-clock" else "12:08"
        assert agent._visible_timed_question(store, CID, pair, f"{answer}\n好的\n{clock}\n你好") == (
            case not in ("same-answer", "wrong-clock"))
        assert not agent._visible_timed_question(store, CID, pair, f"{answer}\n收到\n12:08\n你好")
        if case in ("same-answer", "wrong-clock"):
            return
    ledger.queue_context(ACCOUNT, "before")
    assert ledger.record_incoming(row)
    ledger.record_opening_evidence(CID, CID + ":1", "0", 1, "招聘正文",
                                   [(2, "v1", prior - 55, "sent", CID + ":2")])
    ledger.save_reply_plan(CID, "5", "old", {"ok": True, "parts": [draft], "medias": []})
    with ledger._welcome_conn() as db:
        db.execute("UPDATE reply_plans SET attempted=1")
        db.execute("""UPDATE reply_log SET status='held',scene='Agent',last_step='held',
                    error=?,replied_at=?""", (agent._RECIPIENT_BLOCKED, stamp + 40))
    if case == "unknown":
        ledger.mark_unknown("5", CID, "回执不明")
    monkeypatch.setattr(agent, "_opening_account_matches", lambda *_: True)
    monkeypatch.setattr(agent, "wal_signature", lambda *_: "stable")
    monkeypatch.setattr(agent.remote_cfg, "takeover_sessions", lambda: {CID} if case == "takeover" else set())
    monkeypatch.setattr(agent.remote_cfg, "abandoned_sessions", set)
    monkeypatch.setattr(agent.recipient_locator, "cursor_snapshot", lambda *_: {CID: (5, 5, 0)})
    monkeypatch.setattr(agent, "_visible_opening_candidate", lambda *a, **kw: case != "no-candidate")
    assert agent._restore_opening_answer(store, CFG, ACCOUNT, now - 86400) == (case == "match")
    if case == "match":
        assert ledger.mark_recipient_blocked("5", CID, agent._STUCK_SEARCH)
        ledger.save_reply_plan(CID, "5", "new", {"ok": True, "parts": [draft], "medias": []})
        restarted = load_reply_store(tmp_path / "reply.db")
        restarted.queue_context(ACCOUNT, "after")
        monkeypatch.setattr(agent, "rlog", restarted)
        monkeypatch.setattr(agent.time, "time", lambda: now + 600)
        assert not agent._restore_opening_answer(store, CFG, ACCOUNT, now - 86400)


@pytest.mark.parametrize("change", ["veto", "unique-long", "map", "isolated", "yesterday", "today-retry",
                                    "gateway", "gateway-sent", "gateway-unrelated",
                                    "unknown", "newer", "sent", "other-chat",
                                    "other-error", "paused", "unrecognized-recovery"])
def test_recover_only_confirmed_pre_enter_veto_with_no_outbound(client, monkeypatch, change):
    agent, store, ledger = client
    now = int(time.mktime((*time.localtime()[:3], 21, 0, 0, 0, 0, -1)))
    elapsed = 86400 if change == "yesterday" else 0
    monkeypatch.setattr(agent.time, "time", lambda: now + elapsed)
    store.names = {PEER: "ⅩⅢ."}
    store.add(message(1, now - 6600, sender=ACCOUNT, text="招聘正文"))
    store.add(message(2, now - 6590, sender=ACCOUNT, kind=6, text="位置"))
    store.add(message(3, now - 6100, sender=ACCOUNT, text="进厂可以先看车间和宿舍，具体工作安排会根据意愿确定"))
    long_question = change in ("unique-long", "map", "isolated")
    question = "我好像去看过这个厂，都是站着的，有坐着的吗" if long_question else "流水线还是？"
    if change.startswith("gateway"):
        store.add(message(0, now - 4525, text="好的"))
        question = "想问下是啥工种呢？" if change != "gateway-unrelated" else "想再问你一下呢"
    row = message(4, now - 4500, text=question)
    store.add(row)
    draft = "独立岗位，可以到厂看车间"
    ledger.queue_context(ACCOUNT, "before")
    assert ledger.record_incoming(row)
    ledger.record_opening_evidence(CID, CID + ":1", "0", 1, "招聘正文",
                                   [(2, "v1", now - 6590, "sent", CID + ":2")])
    ledger.save_reply_plan(CID, "4", "old", {"ok": True, "parts": [draft], "medias": []})
    reason = "开场已确认，独立核对已选会话时刻和原来信"
    if change == "unique-long":
        reason = "保持原聊天边界复核回车前拦截的岗位问题"
    if change == "unrecognized-recovery":
        reason = "其他原因"
    if change.startswith("gateway"):
        reason = "模型暂时不可用，复核原来信后重新生成一次"
    error = "无法确定" if change == "other-error" else agent._RECIPIENT_BLOCKED
    if change in ("map", "isolated", "yesterday", "today-retry"):
        reason = "按原来信的独有分句或完整预览复核单条岗位答复"
        if change == "isolated":
            reason = "按同帧独立来信和原会话记录复核未发的岗位答复"
        if change in ("yesterday", "today-retry"):
            reason = "按原会话末行完整文字复核未发的岗位答复"
        error = agent._STUCK_SEARCH
    with ledger._welcome_conn() as db:
        db.execute("UPDATE reply_plans SET attempted=1")
        db.execute("""UPDATE reply_log SET status='held',scene='Agent',last_step='held',
                    error=?,replied_at=?""", (error, now - 600))
        if error == agent._STUCK_SEARCH:
            db.execute("UPDATE reply_plans SET attempted=0")
            db.execute("UPDATE reply_log SET last_step='recipient-blocked'")
        db.execute("""INSERT INTO reply_recoveries (conv_id,message_id,operator,reason,previous_status,
                    previous_error,requested_at,finished_at,outcome,outcome_error)
                    VALUES (?,'4','自动补回',?,'held',?,?,?,'held',?)""",
                   (CID, reason, agent._STUCK_SEARCH, now - 650, now - 600, error))
    if change == "unknown":
        ledger.mark_unknown("4", CID, "未知回执")
    if change in ("newer", "sent", "other-chat", "gateway-sent"):
        store.add(message(5, now - 300, sender=PEER if change == "newer" else ACCOUNT,
                          cid=f"S:{ACCOUNT}_other" if change == "other-chat" else CID, text=draft))
    monkeypatch.setattr(agent, "_opening_account_matches", lambda *_: True)
    monkeypatch.setattr(agent, "wal_signature", lambda *_: "stable")
    monkeypatch.setattr(agent.remote_cfg, "takeover_sessions", lambda: {CID} if change == "paused" else set())
    monkeypatch.setattr(agent.remote_cfg, "abandoned_sessions", set)
    monkeypatch.setattr(agent.recipient_locator, "cursor_snapshot", lambda *_: {CID: (4, 4, 0)})
    monkeypatch.setattr(agent, "_visible_opening_candidate", lambda *a, **kw: True)
    cutoff = now + elapsed - 86400
    expected = change in ("veto", "yesterday", "gateway") or long_question
    assert agent._restore_opening_answer(store, CFG, ACCOUNT, cutoff) == expected
    assert not agent._restore_opening_answer(store, CFG, ACCOUNT, cutoff)


@pytest.mark.parametrize("case", [
    "gateway", "overload", "timeout", "service-timeout", "auth", "too-soon", "other-account", "newer", "answered",
    "takeover", "paused", "attempted", "unknown", "plan", "stale", "wrong-source",
])
def test_recover_model_gateway_once_before_any_send(client, monkeypatch, case):
    agent, store, ledger = client
    now = int(time.time())
    ledger.queue_context(ACCOUNT, "first")
    stamp = now - (90000 if case == "stale" else 4600)
    first, latest = message(1, stamp - 20, text="好的"), message(2, stamp, text="想问下是啥工种呢？")
    for row in (first, latest):
        store.add(row)
        ledger.record_incoming(row)
    ledger.merge_reply_turn(CID, "2", ["1"], "好的\n想问下是啥工种呢？")
    code = {"auth": 401, "overload": 503, "timeout": 504}.get(case, 502)
    error = f"Agent 暂停，待人工处理：ValueError: 模型返回 HTTP {code}：<!DOCTYPE html>"
    if case == "service-timeout":
        error = "Agent 暂停，待人工处理：ValueError: 请求模型服务超时"
    ledger.mark_held("2", CID, error)
    if case == "plan":
        ledger.save_reply_plan(CID, "2", "previous", {"ok": True, "reply": "old"})
    if case == "unknown":
        ledger.mark_unknown("2", CID, error)
    if case in ("newer", "answered"):
        store.add(message(3, stamp + 10, sender=PEER if case == "newer" else ACCOUNT, text="更新"))
    with ledger._welcome_conn() as db:
        if case != "too-soon":
            db.execute("UPDATE reply_log SET replied_at=? WHERE message_id='2'", (now-70,))
        if case == "attempted":
            db.execute("UPDATE reply_log SET attempts=1 WHERE message_id='2'")
        if case == "paused":
            db.execute("INSERT INTO reply_queue_overrides(account_id,conv_id,paused,version) VALUES (?,?,1,'v')",
                       (ACCOUNT, CID))
    monkeypatch.setattr(agent, "_opening_account_matches", lambda *_: case != "other-account")
    monkeypatch.setattr(agent, "_reply_source_identity", lambda: ("other" if case == "wrong-source" else "agent", "v"))
    monkeypatch.setattr(agent.remote_cfg, "takeover_sessions", lambda: {CID} if case == "takeover" else set())
    monkeypatch.setattr(agent.remote_cfg, "abandoned_sessions", set)
    ok = case in ("gateway", "overload", "timeout", "service-timeout")
    assert agent._restore_generation_failure(store, CFG, ACCOUNT, now - 86400) == ok
    if ok:
        assert ledger.pending()[0]["dify_turn"] == "好的\n想问下是啥工种呢？"
        ledger.mark_held("2", CID, error)
        ledger.queue_context(ACCOUNT, "after-restart")
        with ledger._welcome_conn() as db:
            db.execute("UPDATE reply_log SET replied_at=? WHERE message_id='2'", (now-70,))
        assert not agent._restore_generation_failure(store, CFG, ACCOUNT, now - 86400)


@pytest.mark.parametrize("case", ["match", "later", "takeover", "other-question", "negative", "wrong-invite"])
def test_merged_visit_ack_recovery_requires_matching_chat_history_once(client, monkeypatch, case):
    agent, store, ledger = client
    now = int(time.time())
    prompt = "资料收到了。周一下午12点-12点半能到某公司看车间吗？带好身份证。"
    if case == "other-question":
        prompt += "工资接受吗？"
    previous = message(1, now - 800, text="包住么")
    first = message(3, now - 710, text="好")
    row = message(4, now - 705, text="去不了" if case == "negative" else "可以")
    store.add(previous)
    store.add(message(2, now - 720, sender=ACCOUNT, text="工资接受吗？" if case == "wrong-invite" else prompt))
    store.add(first)
    store.add(row)
    if case == "later":
        store.add(message(5, now - 60, sender=ACCOUNT, text="确认了"))
    ledger.queue_context(ACCOUNT, "before")
    for incoming in (previous, first, row):
        assert ledger.record_incoming(incoming)
    with ledger._welcome_conn() as db:
        db.execute("UPDATE reply_log SET status='sent',scene='Agent',last_step='sent-confirmed',reply_text=? WHERE message_id='1'", (prompt,))
    ledger.merge_reply_turn(CID, "4", ["3"], "好\n" + row["text"])
    ledger.mark_skipped("4", CID, "模型判断这条不必回复")
    monkeypatch.setattr(agent, "_opening_account_matches", lambda *_: True)
    monkeypatch.setattr(agent, "wal_signature", lambda *_: "stable")
    monkeypatch.setattr(agent.remote_cfg, "takeover_sessions", lambda: {CID} if case == "takeover" else set())
    monkeypatch.setattr(agent.remote_cfg, "abandoned_sessions", set)
    assert agent._restore_skipped_visit_answer(store, CFG, ACCOUNT, now - 86400) == (case == "match")
    if case == "match":
        assert ledger.pending()[0]["dify_turn"] == "好\n可以"
        ledger.mark_skipped("4", CID, "模型判断这条不必回复")
        assert not agent._restore_skipped_visit_answer(store, CFG, ACCOUNT, now - 86400)


def test_opening_uses_only_unique_greeting_question_in_the_target_chat(client):
    agent, store, _ = client
    incoming = "你好，请问一下这边是什么类型的厂"
    store.add(message(5, int(time.time()), text=incoming))
    assert agent._inbound_search_anchor(store, ACCOUNT, CID) == ("5", incoming)
    store.add(message(6, int(time.time()), cid="S:other", text=incoming))
    assert agent._inbound_search_anchor(store, ACCOUNT, CID) is None


@pytest.mark.parametrize("change", ["stable", "reply", "new-inbound", "other-peer", "still-unverified"])
def test_unique_history_transient_veto_has_one_delayed_recheck(client, monkeypatch, tmp_path, change):
    agent, store, ledger = client
    now = int(time.time())
    row = message(1, now - 600, text="叉车/普工/焊工")
    row["conv_name"] = "甚"
    store.names = {PEER: "甚"}
    store.add(row)
    ledger.queue_context(ACCOUNT, "before")
    assert ledger.record_incoming(row)
    assert ledger.mark_recipient_blocked("1", CID, agent._STUCK_SEARCH)
    monkeypatch.setattr(agent, "_opening_account_matches", lambda *_: True)
    monkeypatch.setattr(agent, "wal_signature", lambda *_: "current")
    monkeypatch.setattr(agent.remote_cfg, "takeover_sessions", set)
    monkeypatch.setattr(agent.remote_cfg, "abandoned_sessions", set)

    def restore():
        return agent._restore_history_search(store, CFG, ACCOUNT, now - 86400)

    assert restore()
    reason = agent._STUCK_SEARCH if change == "still-unverified" else agent._RECIPIENT_BLOCKED
    assert ledger.mark_recipient_blocked("1", CID, reason)
    assert not restore()
    if change == "reply":
        store.add(message(2, now, sender=ACCOUNT, text="岗位介绍"))
    if change == "new-inbound":
        store.add(message(2, now, text="不用了"))
    if change == "other-peer":
        store.add(message(2, now, sender="rival", cid=f"S:{ACCOUNT}_rival", text=row["text"]))
    monkeypatch.setattr(agent.time, "time", lambda: now + 180)
    assert restore() == (change == "stable")
    if change == "stable":
        assert ledger.mark_recipient_blocked("1", CID, reason)
        ledger = load_reply_store(tmp_path / "reply.db")
        ledger.queue_context(ACCOUNT, "after")
        monkeypatch.setattr(agent, "rlog", ledger)
        monkeypatch.setattr(agent.time, "time", lambda: now + 600)
        assert not restore()
        assert not ledger.pending()


@pytest.mark.parametrize("case", ["wrong", "unknown", "both", "newer", "paused", "different", "two-copies"])
def test_only_proven_wrong_chat_opening_can_rejoin_the_queue_once(client, tmp_path, monkeypatch, case):
    agent, store, ledger = client
    now = int(time.time())
    store.names = {PEER: "🐾", "rival": "GG"}
    other = f"S:{ACCOUNT}_rival"
    store.add(message(1, now - 4500, text="做寒假工"))
    latest = message(2, now - 4490, text="什么岗位")
    latest["conv_name"] = "🐾"
    store.add(latest)
    store.add(message(3, now - 4480, sender="rival", cid=other, text="什么岗位"))
    if case != "unknown":
        store.add(message(4, now - 60, sender=ACCOUNT, cid=other, text="其他内容" if case == "different" else "招聘正文"))
    if case == "both":
        store.add(message(5, now - 50, sender=ACCOUNT, text="招聘正文"))
    if case == "two-copies":
        store.add(message(6, now - 61, sender=ACCOUNT, cid=other, text="招聘正文"))
    if case == "newer":
        store.add(message(7, now - 20, text="不去了"))
    ledger.queue_context(ACCOUNT, "before")
    assert ledger.record_incoming(latest)
    ledger.mark_unknown("2", CID, agent._WRONG_OPENING, "开场", "招聘正文")
    with ledger._welcome_conn() as db:
        db.execute("UPDATE reply_log SET replied_at=?", (now - 59,))
        if case == "paused":
            db.execute("INSERT INTO reply_queue_overrides VALUES (?,?,1,1,0)", (ACCOUNT, CID))
    monkeypatch.setattr(agent.remote_cfg, "takeover_sessions", set)
    monkeypatch.setattr(agent.remote_cfg, "abandoned_sessions", set)
    monkeypatch.setattr(agent, "_opening_account_matches", lambda *_: True)
    monkeypatch.setattr(agent, "wal_signature", lambda *_: "current")
    assert agent._restore_misrouted_opening(store, CFG, ACCOUNT, now - 86400) == (case == "wrong")
    ledger = load_reply_store(tmp_path / "reply.db")
    ledger.queue_context(ACCOUNT, "after")
    monkeypatch.setattr(agent, "rlog", ledger)
    assert not agent._restore_misrouted_opening(store, CFG, ACCOUNT, now - 86400)
    if case == "wrong":
        assert [(r["message_id"], r["last_step"]) for r in ledger.pending()] == [("2", "catchup-queued")]
        assert len(ledger.recent_reply_recoveries()) == 1
    else:
        assert ledger.recent()[0]["status"] == "unknown"


@pytest.mark.parametrize("name", ["张先生", " ", "🐾", ".", "1a b", "南宫"])
@pytest.mark.parametrize("change", ["target", "delayed", "wrong", "moved"])
def test_select_second_unread_row_and_verify_same_name_greeting(client, monkeypatch, name, change):
    agent, store, _ = client
    other = f"S:{ACCOUNT}_rival"
    store.names = {PEER: name, "rival": "另一人" if name == "南宫" else name}
    store.add(message(1, 100, text="你好"))
    store.add(message(2, 101, sender="rival", cid=other, text="你好"))
    initial = {CID: (1, 2, 1), other: (1, 3, 1)}
    after = {CID: (1, 2, int(change == "wrong")), other: (1, 3, int(change != "wrong"))}
    monkeypatch.setattr(agent.recipient_locator, "cursor_snapshot", lambda store: initial)
    snapshots = [initial, initial, after] if change == "delayed" else [initial, after]
    monkeypatch.setattr(agent, "_fresh_cursors", MagicMock(side_effect=snapshots))
    monkeypatch.setattr(agent, "_recipient_ocr_enabled", False)
    monkeypatch.setattr(agent, "_opening_account_matches", lambda *_: True)
    monkeypatch.setattr(agent, "_chat_header_frame", lambda: (1, "same title"))
    monkeypatch.setattr(agent, "_recipient_search_field", lambda: (1, b"search"))
    monkeypatch.setattr(agent, "_recipient_heading", lambda: None)
    monkeypatch.setattr(agent, "_unread_row", MagicMock(side_effect=[(176, 152), None if change == "moved" else (176, 152)]))
    monkeypatch.setattr(agent.win, "win32gui", MagicMock(), raising=False)
    agent.win.win32gui.GetForegroundWindow.return_value = 1
    agent.win.win32gui.GetWindowRect.return_value = (0, 0, 810, 620)
    for method in ("tap", "hotkey", "click"):
        monkeypatch.setattr(agent.win, method, MagicMock(), raising=False)
    monkeypatch.setattr(agent, "_outbound_snapshot", MagicMock(side_effect=[{}, {"4": "岗位介绍"}]))

    def sender(*args, log, **kwargs):
        log("步骤0 前台就位")
        for key in ("f", "a", "v"):
            agent.win.hotkey("ctrl", key)
        agent.win.tap("enter")
        log("步骤1 已打开会话")
        agent.win.hotkey("ctrl", "v")
        log("步骤3 验证")
        agent.win.tap("enter")
        return {"ok": True, "conversation_id": CID}

    agent.core_send.send.side_effect = sender
    result = agent._send_text(store, name, CID, "岗位介绍", route="opening", log_fn=MagicMock(),
                              message_id="1", part=1)
    assert agent.win.click.call_count == int(change != "moved")
    verified = change in ("target", "delayed")
    assert agent.win.tap.call_count == agent.win.hotkey.call_count == int(verified)
    assert result[0] == ("sent" if verified else "blocked")


@pytest.mark.parametrize("case", ["unread", "read", "no-row", "duplicate", "answered", "takeover", "newer",
                                  "other-account", "non-greeting", "read-before-dispatch", "changed-opening"])
def test_misrouted_greeting_recovers_once_via_original_unread_row(client, monkeypatch, tmp_path, case):
    from tests.test_contact_welcome import CARD, location_body

    agent, store, ledger = client
    now = int(time.time())
    other = f"S:{ACCOUNT}_rival"
    name = "南宫"
    store.names = {PEER: name, "rival": "另一人"}
    greeting = "你好" if case == "non-greeting" else "我已经添加了你，现在我们可以开始聊天了。"
    latest = {**message(2, now - 120, text=greeting), "conv_name": name}
    store.add(message(1, now - 120, kind=1011, text=""))
    store.add(latest)
    store.add(message(3, now - 60, cid=other, sender=ACCOUNT, text="岗位介绍"))
    if case == "duplicate":
        store.add(message(4, now - 59, cid=other, sender=ACCOUNT, text="岗位介绍"))
    if case == "answered":
        store.add(message(4, now - 30, sender=ACCOUNT, text="已答复"))
    if case == "newer":
        store.add(message(4, now - 30, text="不去了"))
    ledger.queue_context(ACCOUNT, "before")
    assert ledger.record_incoming(latest)
    ledger.mark_unknown("2", CID, agent._WRONG_OPENING, "开场", "岗位介绍")
    ledger.hold_misrouted_search(ACCOUNT, PEER, agent._picker_search_digest(name))
    with ledger._welcome_conn() as db:
        db.execute("UPDATE reply_log SET replied_at=?", (now - 60,))
    monkeypatch.setattr(agent.remote_cfg, "takeover_sessions", lambda: {CID} if case == "takeover" else set())
    monkeypatch.setattr(agent.remote_cfg, "abandoned_sessions", set)
    monkeypatch.setattr(agent, "_opening_account_matches", lambda *_: case != "other-account")
    monkeypatch.setattr(agent, "wal_signature", lambda *_: "current")
    monkeypatch.setattr(agent, "_recipient_ocr_enabled", False)
    monkeypatch.setattr(agent, "_recipient_search_field", lambda: (1, b"search"))
    monkeypatch.setattr(agent, "_unread_row", lambda *_: None if case == "no-row" else (176, 152))
    cursors = {CID: (1, 2, int(case != "read")), other: (1, 3, 0)}
    monkeypatch.setattr(agent.recipient_locator, "cursor_snapshot", lambda _: cursors.copy())
    recover = case in ("unread", "read-before-dispatch", "changed-opening")
    assert agent._restore_misrouted_opening(store, CFG, ACCOUNT, now - 86400) == recover
    if not recover:
        assert not ledger.pending()
        assert ledger.recent()[0]["status"] == "unknown"
        return

    ledger = load_reply_store(tmp_path / "reply.db")
    ledger.queue_context(ACCOUNT, "after")
    monkeypatch.setattr(agent, "rlog", ledger)
    assert not agent._restore_misrouted_opening(store, CFG, ACCOUNT, now - 86400)
    assert len(ledger.recent_reply_recoveries()) == 1
    if case == "read-before-dispatch":
        cursors[CID] = (1, 2, 0)
    brain = MagicMock(reply_provider="agent")
    brain.flow.return_value = {"nodes": []}
    body = "新岗位" if case == "changed-opening" else "岗位介绍"
    brain.opening.return_value = {"ok": True, "version": "v1", "items": [
        {"seq": 1, "kind": "text", "content": body, "delay_ms": 0},
        {"seq": 2, "kind": "location", "location": CARD, "delay_ms": 0}]}
    brain.opening_card_permission.return_value = "allow"
    monkeypatch.setattr(agent, "_brain", brain)
    monkeypatch.setattr(agent, "_flow_state", agent.flow_state_mod.FlowState(tmp_path / "flow.db"))
    monkeypatch.setattr(agent, "GREET_STATE", tmp_path / ".greeted.json")
    monkeypatch.setattr(agent, "_chat_header_frame", lambda: (1, "stable"))
    monkeypatch.setattr(agent, "_recipient_heading", lambda: None)
    monkeypatch.setattr(agent.win, "win32gui", MagicMock(), raising=False)
    agent.win.win32gui.GetForegroundWindow.return_value = 1
    agent.win.win32gui.GetWindowRect.return_value = (0, 0, 810, 620)
    for method in ("tap", "hotkey", "click"):
        monkeypatch.setattr(agent.win, method, MagicMock(), raising=False)

    def sender(_store, term, body, *, expect_id, log, **kwargs):
        assert term == agent._UNNAMED_CHAT and expect_id == CID
        log("步骤0 前台就位")
        for key in ("f", "a", "v"):
            agent.win.hotkey("ctrl", key)
        agent.win.tap("enter")
        cursors[CID] = (1, 2, 0)
        log("步骤1 已打开会话")
        agent.win.hotkey("ctrl", "v")
        log("步骤3 验证")
        agent.win.tap("enter")
        store.add(message(5, int(time.time()), sender=ACCOUNT, text=body))
        log("步骤4 已发送")
        return {"ok": True, "conversation_id": CID}

    def send_card(_store, cid, lng, lat, address, name, *, authorize, authorize_enter, **kwargs):
        assert cid == CID and authorize() and authorize_enter()
        assert (lng, lat, address, name) == (CARD["lng"], CARD["lat"], CARD["address"], CARD["name"])
        store.add(message(6, int(time.time()), sender=ACCOUNT, kind=6, text=location_body(agent, CARD)))
        return True, "已回车"

    card_sender = MagicMock(side_effect=send_card)
    monkeypatch.setattr(agent, "_send_location_to_recipient", card_sender)
    agent.core_send.send.side_effect = sender
    agent.drain(store, {**CFG, "cooldown": 0})
    ledger = load_reply_store(tmp_path / "reply.db")
    ledger.queue_context(ACCOUNT, "restart")
    monkeypatch.setattr(agent, "rlog", ledger)
    agent.drain(store, {**CFG, "cooldown": 0})
    brain.chat.assert_not_called()
    assert agent.core_send.send.call_count == int(case == "unread")
    assert agent.win.click.call_count == int(case == "unread")
    assert card_sender.call_count == int(case == "unread")
    if case == "unread":
        assert [call.args[:4] for call in brain.log_receipt.call_args_list] == [
            (CID, 1, "text", "sent"), (CID, 2, "location", "sent")]
        assert f"{CID}:6" in ledger.opening_card_evidence(CID)
        assert CID in agent._load_greeted()


@pytest.mark.parametrize("change", [
    "ok", "different-time", "other-chat-opened", "row-moved", "new-message", "no-row",
    "compact-first", "compact-conflict", "compact-both", "numeric-message", "different-reply",
    "split-reader", "second-conflict", "ambiguous-digits", "extra-clock", "wrong-greeting",
])
def test_read_namesake_sends_only_after_both_clocks_and_original_messages_match(client, monkeypatch, change):
    agent, store, _ = client
    start = int(time.mktime((*time.localtime()[:3], 10, 7, 5, 0, 0, -1)))
    monkeypatch.setattr(agent.time, "time", lambda: start + 7300)
    store.names = {PEER: ".", "rival": "."}
    store.add(message(1, start, text="我已经添加了你，现在我们可以开始聊天了。"))
    store.add(message(2, start + 3131, text="你好"))
    initial = {CID: (1, 3, 0), "other": (1, 4, 1)}
    current = dict(initial)
    if change == "other-chat-opened":
        current["other"] = (1, 5, 0)
    monkeypatch.setattr(agent, "_fresh_cursors", MagicMock(side_effect=[initial, current]))
    monkeypatch.setattr(agent, "_recipient_ocr_enabled", False)
    monkeypatch.setattr(agent, "_opening_account_matches", lambda *_: True)
    monkeypatch.setattr(agent, "_chat_header_frame", lambda: (1, "unchanged"))
    monkeypatch.setattr(agent, "_recipient_search_field", lambda: (1, b"search"))
    monkeypatch.setattr(agent, "_recipient_heading", lambda: None)
    monkeypatch.setattr(agent, "_chat_transcript", lambda *_: ("region", b"pair"))
    text = "10:07\n我已经添加了你，现在我们可以开始聊天了。\n10:59\n你好"
    if change in ("compact-first", "compact-conflict", "compact-both", "numeric-message", "different-reply"):
        text = text.replace("10:07", "1007\n你已添加了，现在可以开始聊天了。")
    if change == "compact-conflict":
        text = text.replace("1007", "1008")
    if change == "compact-both":
        text = text.replace("10:59", "1059")
    if change == "numeric-message":
        text = "10:08\n" + text
    if change == "different-reply":
        text = text.replace("你好", "您好")
    if change == "different-time":
        text = text.replace("10:59", "10:58")
    if change in ("split-reader", "second-conflict", "ambiguous-digits", "extra-clock", "wrong-greeting"):
        text = text.replace("10:07", "1O07\n你已添加了，现在可以开始聊天了。")
    if change == "wrong-greeting":
        text = text.replace("我已经", "我已经又")
    if change == "ambiguous-digits":
        text = text.replace("1O07", "1O08")
    if change == "second-conflict":
        text = text.replace("10:59", "10:58")

    def recognize(frames, language, **kwargs):
        assert frames == (b"pair",)
        if language == "zh-Hans-CN":
            return text
        return "10:07\n...\n10:59\n..." + ("\n11:14" if change == "extra-clock" else "")

    monkeypatch.setattr(agent, "_read_recipient_ocr", recognize)
    point = None if change == "no-row" else (132, 351)
    monkeypatch.setattr(agent, "_opening_pair_row", MagicMock(side_effect=[point, None if change == "row-moved" else point]))
    monkeypatch.setattr(agent.win, "win32gui", MagicMock(), raising=False)
    agent.win.win32gui.GetForegroundWindow.return_value = 1
    agent.win.win32gui.GetWindowRect.return_value = (0, 0, 810, 620)
    for method in ("tap", "hotkey", "click"):
        monkeypatch.setattr(agent.win, method, MagicMock(), raising=False)
    monkeypatch.setattr(agent, "_outbound_snapshot", MagicMock(side_effect=[{}, {"4": "岗位介绍"}]))

    def sender(*args, log, **kwargs):
        log("步骤0 前台就位")
        for key in ("f", "a", "v"):
            agent.win.hotkey("ctrl", key)
        agent.win.tap("enter")
        if change == "new-message":
            store.add(message(3, start + 7200, text="等一下"))
        log("步骤1 已打开会话")
        agent.win.hotkey("ctrl", "v")
        log("步骤3 验证")
        agent.win.tap("enter")
        return {"ok": True, "conversation_id": CID}

    agent.core_send.send.side_effect = sender
    result = agent._send_text(store, ".", CID, "岗位介绍", route="opening", log_fn=MagicMock())
    assert agent.win.click.call_count == int(change not in ("no-row", "row-moved"))
    verified = change in ("ok", "compact-first", "split-reader")
    assert agent.win.tap.call_count == agent.win.hotkey.call_count == int(verified)
    assert result[0] == ("sent" if verified else "blocked")


@pytest.mark.parametrize("change", ["selected", "hover", "different-row", "shared-clock", "lost-focus", "wrong-time",
                                    "different-answer", "missing-clock", "other-greeting"])
def test_short_bubble_needs_both_unique_clocks_and_exact_selected_row(client, monkeypatch, change):
    agent, store, _ = client
    start = int(time.mktime((*time.localtime()[:3], 10, 7, 5, 0, 0, -1)))
    monkeypatch.setattr(agent.time, "time", lambda: start + 7200)
    greeting = "我已经添加了你，现在我们可以开始聊天了。"
    pair = ("2", start, start + 3131, greeting, "你好")
    if change == "shared-clock":
        store.add(message(3, start + 5, cid=f"S:{ACCOUNT}_another", sender="another", text="新的消息"))
    shot = MagicMock()
    monkeypatch.setitem(sys.modules, "screenshot", shot)
    pixels = bytearray(500 * 240 * 4)
    if change != "hover":
        for y in range(100, 131):
            pixels[y * 2000:(y + 1) * 2000] = bytes((248, 147, 103, 0)) * 500
    shot.grab.return_value = (500, 240, pixels)
    monkeypatch.setattr(agent, "_chat_pane_left", lambda *_: 300)
    monkeypatch.setattr(agent.win, "win32gui", MagicMock(), raising=False)
    agent.win.win32gui.GetForegroundWindow.return_value = 2 if change == "lost-focus" else 1
    point = (120, 180 if change == "different-row" else 115)
    first = f"10D7\n你已添加了，现在可以开始聊天了。\n{greeting}\n10:59\n你妤"
    if change == "different-answer":
        first = first.replace("你妤", "不去")
    if change == "other-greeting":
        first = first.replace("你妤", "您好")
    enlarged = "10:07\n10:59"
    if change == "wrong-time":
        enlarged = "10:06\n10:59"
    if change == "missing-clock":
        enlarged = "10:59"
    monkeypatch.setattr(agent, "_read_recipient_ocr", MagicMock(return_value=enlarged))
    def selected():
        return agent._selected_opening_row(store, CID, pair, 1, point)
    assert agent._visible_opening_pair(pair, first, b"same", selected_row=selected) == (change == "selected")


@pytest.mark.parametrize("case", ["ok", "different-tip", "different-text", "wrong-time"])
def test_gray_tip_recheck_uses_the_original_frame_and_requires_the_complete_event(client, monkeypatch, case):
    agent, _, _ = client
    start = int(time.mktime((*time.localtime()[:3], 10, 7, 5, 0, 0, -1)))
    monkeypatch.setattr(agent.time, "time", lambda: start + 7200)
    greeting = "我已经添加了你，现在我们可以开始聊天了。"
    pair = ("2", start, start + 3131, greeting, "你好")
    first = f"1007\n你已添功了，现在可以开始聊夫了。\n{greeting}\n10:59\n你好"
    missed = "你已添加了，现在可以开始聊天了。" if case != "different-tip" else "请注意核对对方身份"
    contrasted = MagicMock(return_value=f"10:07\n{missed}\n{greeting}\n10:59\n你好")
    monkeypatch.setattr(agent, "_contrast_transcript", contrasted)
    if case == "different-text":
        first = first.replace("我已经", "我早已")
    if case == "wrong-time":
        first = first.replace("10:59", "10:57")
    assert agent._visible_opening_pair(pair, first, b"immutable") == (case == "ok")
    contrasted.assert_called_once_with(b"immutable")


def test_greeting_on_same_frame_needs_the_identical_first_character(client):
    import struct
    import zlib
    agent, _, _ = client
    width, height = 600, 300
    rows = [bytearray(b"\x00" + b"\xff" * width * 3) for _ in range(height)]
    def draw(x0, y0, reverse=False):
        for y in range(24):
            for x in range(24):
                if (x == 0 or x == 23 or x == y or y in (3, 7, 20)) != reverse:
                    rows[y0+y][(x0+x)*3+2] = 0
    def frame():
        data = zlib.compress(b"".join(rows))
        return (b"\x89PNG\r\n\x1a\n" + bytes(8) + struct.pack(">II", width, height)
                + bytes(9) + struct.pack(">I", len(data)) + b"IDAT" + data)
    for index in range(7):
        draw(20 + index*26, 20)
    draw(20, 200)
    draw(46, 200)
    assert agent._same_greeting_glyph(frame())
    draw(20, 200, reverse=True)
    assert not agent._same_greeting_glyph(frame())
    assert not agent._same_greeting_glyph(b"")


@pytest.mark.parametrize("case", ["ok", "stale-row", "other-message", "other-clock", "empty", "different-tip"])
def test_clipped_hello_requires_same_image_incoming_bubbles_and_two_clocks(client, monkeypatch, case):
    agent, _, _ = client
    start = int(time.mktime((*time.localtime()[:3], 10, 7, 5, 0, 0, -1)))
    monkeypatch.setattr(agent.time, "time", lambda: start + 7200)
    greeting = "我已经添加了你，现在我们可以开始聊天了。"
    pair = ("2", start, start + 3131, greeting, "你好")
    first = f"1007\n你已添加了，现在可以开始聊天了。\n{greeting}\n10:59\n仿奸"
    def read(images, language, **kwargs):
        assert images == (b"same",)
        if kwargs.get("left_bubbles"):
            if case == "empty":
                return ""
            if case == "different-tip":
                return "其他人发消息\n你好"
            return "我已经添加了你\n" + ("您好" if case == "other-message" else "你好")
        return "10:07\n10:58" if case == "other-clock" else "10:07\n10:59"
    monkeypatch.setattr(agent, "_read_recipient_ocr", read)
    assert agent._visible_opening_pair(pair, first, b"same", selected_row=lambda: case != "stale-row") == (case == "ok")


@pytest.mark.parametrize("change", ["same", "clock", "bubble", "extra", "other", "no-image"])
def test_short_bubble_needs_independent_same_frame_proof(client, monkeypatch, change):
    agent, _, _ = client
    start = int(time.mktime((*time.localtime()[:3], 10, 7, 5, 0, 0, -1)))
    monkeypatch.setattr(agent.time, "time", lambda: start + 7200)
    greeting = "我已经添加了你，现在我们可以开始聊天了。"
    pair = ("2", start, start + 3131, greeting, "你好")
    first = f"1007\n你已添加了，现在可以开始聊天了。\n{greeting}\n10:59\n你妤"
    second = first.replace("1007", "10:07").replace("你妤", "你好")
    if change == "clock":
        first = first.replace("1007", "1008")
    if change == "bubble":
        second = second.replace("你好", "您好")
    if change == "extra":
        second += "\n你好"
    if change == "other":
        second = second.replace("10:59", "10:58")
    frame = None if change == "no-image" else b"same-screen"
    def read(images, language, **kwargs):
        assert images == (frame,)
        return second if language == "zh-Hans-CN" else "10:07\n10:59"
    monkeypatch.setattr(agent, "_read_recipient_ocr", read)
    assert agent._visible_opening_pair(pair, first, frame) == (change == "same")


@pytest.mark.parametrize("text", ["你好", "？", "我已经添加了你，现在我们可以开始聊天了。", "李同学13900000000", "[图片]"])
def test_never_use_generic_or_sensitive_text_as_contact_search(client, text):
    agent, store, _ = client
    store.add(message(1, 100, text=text))
    assert agent._inbound_search_anchor(store, ACCOUNT, CID) is None


@pytest.mark.parametrize("first_contact", [True, False])
@pytest.mark.parametrize("change", ["remark", "rival-renamed", "new-inbound", "search-stuck"])
def test_ambiguous_search_waits_for_new_evidence_without_blocking_other_chats(
    client, monkeypatch, tmp_path, first_contact, change,
):
    agent, store, ledger = client
    other = f"S:{ACCOUNT}_second"
    store.names = {PEER: "张先生", "rival": "Ai 张先生", "second": "下一位"}
    if change == "search-stuck":
        store.names[PEER] = "🐾"
    stamp = int(time.time()) - 30
    for mid, sender, cid in [(1, PEER, CID), (2, "second", other)]:
        row = message(mid, stamp + mid, cid=cid, sender=sender, text="你好")
        row["conv_name"] = store.names[sender]
        store.add(row)
        assert ledger.record_incoming(row)

    brain = MagicMock(reply_provider="agent")
    brain.flow.return_value = {"nodes": []}
    brain.opening.return_value = {
        "ok": True, "items": [{"seq": 1, "kind": "text", "content": "岗位介绍", "delay_ms": 0}],
    }
    brain.chat.return_value = {"ok": True, "reply": "接着聊", "trace_id": "reply-trace"}
    calls = []

    def send(store, name, cid, text, *, evidence, **options):
        calls.append((cid, name, text))
        if len(calls) == 1:
            evidence.update(unsent=True, ambiguous_search=True, search_stuck=change == "search-stuck")
            return "blocked", agent._RECIPIENT_BLOCKED, ""
        return "sent", "confirmed", f"{cid}:{10 + len(calls)}"

    monkeypatch.setattr(agent, "_brain", brain)
    monkeypatch.setattr(agent, "_guard_recipient", True)
    monkeypatch.setattr(agent, "_send_text", send)
    monkeypatch.setattr(agent, "_flow_state", agent.flow_state_mod.FlowState(tmp_path / "flow.db"))
    monkeypatch.setattr(agent, "GREET_STATE", tmp_path / ".greeted.json")
    agent._save_greeted({other} if first_contact else {CID, other})
    monkeypatch.setattr(agent.remote_cfg, "takeover_sessions", set)
    monkeypatch.setattr(agent.remote_cfg, "abandoned_sessions", set)
    cfg = {**CFG, "cooldown": 0}
    agent.drain(store, cfg)
    first_body = "岗位介绍" if first_contact else "接着聊"
    assert calls == [(CID, store.names[PEER], first_body), (other, "下一位", "接着聊")]
    monkeypatch.setattr(agent, "rlog", load_reply_store(tmp_path / "reply.db"))
    for _ in range(3):
        agent.drain(store, cfg)
    assert len(calls) == 2
    expected = "张先生"
    if change in ("remark", "search-stuck"):
        expected = "张先生Z1234"
        with closing(store._conn("user.db")) as conn, conn:
            conn.execute("INSERT INTO external_user_relation_v3 VALUES (?, ?, '')", (PEER, expected))
    elif change == "rival-renamed":
        store.names["rival"] = "另一位"
    else:
        latest = message(3, stamp + 10, text="？")
        latest["conv_name"] = expected
        store.add(latest)
        assert agent.rlog.record_incoming(latest)
    agent.drain(store, cfg)
    agent.drain(store, cfg)
    recovered = [(CID, expected, first_body)]
    if first_contact and change == "new-inbound":
        # The follow-up question also needs an answer after the missing opening.
        recovered.append((CID, expected, "接着聊"))
    assert calls[2:] == recovered


@pytest.mark.parametrize("changed", [None, "newer-inbound", "already-replied"])
@pytest.mark.parametrize("title", ["小e（工作时间09~18点）", "松下11/30温志添"])
def test_recent_title_hold_automatically_requeues_once_with_fresh_history(client, monkeypatch, changed, title):
    agent, store, ledger = client
    monkeypatch.setattr(agent, "_guard_recipient", True)
    stamp = int(time.time()) - 5
    store.names[PEER] = title
    row = {**message(1, stamp), "conv_name": store.names[PEER]}
    store.add(row)
    ledger.record_incoming(row)
    ledger.mark_held(1, CID, agent._RECIPIENT_BLOCKED, "Agent")
    if changed == "newer-inbound":
        store.add(message(2, stamp + 1))
    if changed == "already-replied":
        store.add(message(2, stamp + 1, sender=ACCOUNT))

    agent._recover_missing_direct_names(store, CFG, ACCOUNT)
    if changed:
        assert ledger.pending() == []
        return
    assert [(r["message_id"], r["last_step"]) for r in ledger.pending()] == [("1", "title-recovery-queued")]
    ledger.mark_held(1, CID, agent._RECIPIENT_BLOCKED, "Agent")
    agent._recover_missing_direct_names(store, CFG, ACCOUNT)
    assert ledger.pending() == []

def test_resident_drains_ocr_title_hold_as_normal_reply_once(client, monkeypatch, tmp_path):
    agent, store, ledger = client
    stamp = int(time.time()) - 5
    name = store.names[PEER] = "小e（工作时间09~18点）"
    inbound = {**message(1, stamp, text="岗位在哪里？"), "conv_name": name}
    store.add(inbound)
    assert ledger.record_incoming(inbound)
    ledger.mark_held(1, CID, agent._RECIPIENT_BLOCKED, "Agent")
    brain = MagicMock(reply_provider="agent")
    brain.flow.return_value = {"nodes": []}
    brain.chat.return_value = {"ok": True, "reply": "请看岗位地址。", "trace_id": "reply-trace"}
    send = MagicMock(return_value=("sent", "confirmed", "2"))
    monkeypatch.setattr(agent, "_brain", brain)
    monkeypatch.setattr(agent, "_guard_recipient", True)
    monkeypatch.setattr(agent, "_send_text", send)
    monkeypatch.setattr(agent, "_flow_state", agent.flow_state_mod.FlowState(tmp_path / "flow.db"))
    monkeypatch.setattr(agent, "GREET_STATE", tmp_path / ".greeted.json")
    monkeypatch.setattr(agent.remote_cfg, "takeover_sessions", set)
    monkeypatch.setattr(agent.remote_cfg, "abandoned_sessions", set)
    cfg = {**CFG, "cooldown": 0}

    assert agent.drain(store, cfg)["sent"] == 1
    assert agent.drain(store, cfg)["sent"] == 0
    brain.opening.assert_not_called()
    assert brain.chat.call_args.args == ("岗位在哪里？", CID)
    assert (send.call_args.args[1:], send.call_args.kwargs["route"]) == (
        (name, CID, "请看岗位地址。"), "auto",
    )
    send.assert_called_once()
    assert ledger.recent()[0]["last_step"] == "sent-confirmed"
    assert ledger.recent_reply_recoveries()[0]["outcome"] == "sent"

@pytest.mark.parametrize(("state", "change"), [
    ("fresh", None), ("fresh", "collision"),
    ("legacy-skip", None), ("legacy-skip", "collision"), ("legacy-skip", "late-outbound"),
    ("legacy-opening-hold", None), ("legacy-opening-hold", "collision"), ("legacy-opening-hold", "late-outbound"),
])
def test_resident_uses_verified_remark_for_existing_conversation(client, monkeypatch, tmp_path, state, change):
    agent, store, ledger = client
    stamp = int(time.time()) - 5
    remark = "CR0123456789abcdef"
    store.names = {PEER: "ㅤ", "another_peer": "ㅤ"}
    with closing(store._conn("user.db")) as conn, conn:
        conn.execute("INSERT INTO external_user_relation_v3 VALUES (?,?,?)", (PEER, remark, ""))
        if change == "collision":
            conn.execute("INSERT INTO external_user_relation_v3 VALUES (?,?,?)", ("another_peer", remark, ""))
    store.add(message(1, stamp - 60, sender=ACCOUNT, text="此前已发过岗位介绍"))
    inbound = {**message(2, stamp, text="现在23了吗"), "conv_name": remark if state == "legacy-opening-hold" else CID}
    store.add(inbound)
    assert ledger.record_incoming(inbound)
    if state == "legacy-skip":
        ledger.mark_skipped(2, CID, LEGACY_SKIP)
    elif state == "legacy-opening-hold":
        ledger.mark_held(2, CID, agent._RECIPIENT_BLOCKED, "开场")

    brain = MagicMock(reply_provider="agent")
    brain.flow.return_value = {"nodes": []}
    brain.chat.return_value = {"ok": True, "reply": "具体工价按岗位确认。", "trace_id": "reply-trace"}
    brain.opening.return_value = {"ok": True, "items": [
        {"seq": 1, "kind": "text", "content": "岗位介绍", "delay_ms": 0},
    ]}
    if change == "late-outbound":
        def reply_after_human(*args, **kwargs):
            store.add(message(3, stamp + 1, sender=ACCOUNT))
            return brain.chat.return_value
        brain.chat.side_effect = reply_after_human
    send = MagicMock(return_value=("sent", "confirmed", "3"))
    monkeypatch.setattr(agent, "_brain", brain)
    monkeypatch.setattr(agent, "_guard_recipient", True)
    monkeypatch.setattr(agent, "_send_text", send)
    monkeypatch.setattr(agent, "_flow_state", agent.flow_state_mod.FlowState(tmp_path / "flow.db"))
    monkeypatch.setattr(agent, "GREET_STATE", tmp_path / ".greeted.json")
    if state == "fresh":
        agent._save_greeted({CID})
    monkeypatch.setattr(agent.remote_cfg, "takeover_sessions", set)
    monkeypatch.setattr(agent.remote_cfg, "abandoned_sessions", set)
    cfg = {**CFG, "cooldown": 0}

    result = agent.drain(store, cfg)
    brain.opening.assert_not_called()
    if change == "late-outbound":
        assert result["sent"] == 0
        send.assert_not_called()
        return
    # 2026-12-15：备注被另一联系人共用（collision）不再判冲突，同样正常发送
    assert result["sent"] == 1
    assert agent.drain(store, cfg)["sent"] == 0
    assert brain.chat.call_args.args == ("现在23了吗", CID)
    assert (send.call_args.args[1:], send.call_args.kwargs["route"]) == (
        (remark, CID, "具体工价按岗位确认。"), "auto",
    )
    send.assert_called_once()
    assert ledger.recent()[0]["last_step"] == "sent-confirmed"

def test_new_contact_recovers_first_opening_once_after_unique_remark(client, monkeypatch, tmp_path):
    agent, store, ledger = client
    store.names = {PEER: "ㅤ", "another_peer": "ㅤ"}
    inbound = message(1, int(time.time()) - 5, text="你好")
    store.add(inbound)
    assert ledger.record_incoming(inbound)

    brain = MagicMock(reply_provider="agent")
    brain.flow.return_value = {"nodes": []}
    brain.opening.return_value = {"ok": True, "items": [
        {"seq": 1, "kind": "text", "content": "岗位介绍", "delay_ms": 0},
    ]}
    send = MagicMock(return_value=("sent", "confirmed", "2"))
    monkeypatch.setattr(agent, "_brain", brain)
    monkeypatch.setattr(agent, "_guard_recipient", True)
    monkeypatch.setattr(agent, "_send_text", send)
    monkeypatch.setattr(agent, "_flow_state", agent.flow_state_mod.FlowState(tmp_path / "flow.db"))
    monkeypatch.setattr(agent, "GREET_STATE", tmp_path / ".greeted.json")
    monkeypatch.setattr(agent.remote_cfg, "takeover_sessions", set)
    monkeypatch.setattr(agent.remote_cfg, "abandoned_sessions", set)
    cfg = {**CFG, "cooldown": 0}

    assert agent.drain(store, cfg)["blocked"] == 1
    assert ledger.recent()[0]["last_step"] == "recipient-blocked"
    send.assert_not_called()
    with closing(store._conn("user.db")) as conn, conn:
        conn.execute("INSERT INTO external_user_relation_v3 VALUES (?,?,'')", (PEER, "CR-new-contact"))
    agent.drain(store, cfg)
    agent.drain(store, cfg)

    send.assert_called_once()
    assert send.call_args.args[1:] == ("CR-new-contact", CID, "岗位介绍")
    assert send.call_args.kwargs["route"] == "opening"
    brain.chat.assert_not_called()
    assert CID in agent._load_greeted()


@pytest.mark.parametrize("kind", [0, 2, 573])
def test_reviewed_recovery_compares_original_single_symbol(client, monkeypatch, kind):
    agent, store, _ = client
    stamp = int(time.time()) - 60
    store.add(message(1, stamp, kind=kind, text=b"\x0a\x01?"))
    monkeypatch.setattr(agent, "_pb_text", lambda _: " ")
    row = {"message_id": "1", "msg_time": stamp, "in_text": "?",
           "last_step": "reviewed-title-recovery-queued"}
    assert agent._missing_name_recovery_history(store, ACCOUNT, CID, row) == 0
    row["in_text"] = "!"
    assert agent._missing_name_recovery_history(store, ACCOUNT, CID, row) is None


@pytest.mark.parametrize("case", ["initial", "stable", "missing", "switch", "before-enter"])
def test_private_followup_window_check(client, monkeypatch, case):
    agent, store, _ = client
    monkeypatch.setattr(agent, "_recipient_ocr_enabled", False)
    monkeypatch.setattr(agent, "_recipient_binding_enabled", True)
    monkeypatch.setattr(agent.remote_cfg, "recipient_binding_account_active", lambda account: account == ACCOUNT)
    monkeypatch.setattr(agent.remote_cfg, "recipient_bindings", lambda *_: {})
    monkeypatch.setattr(agent, "find_data_dir", lambda: store.data_dir)
    monkeypatch.setattr(agent, "_foreground_sample", lambda: {"window_class": "WeWorkWindow", "foreground_pid": 5})
    monkeypatch.setattr(agent, "_recipient_search_field", MagicMock(side_effect=[
        (1, b"before"), (1, b"query"), (1, b"query"), None]))
    monkeypatch.setattr(agent, "_recipient_heading", lambda: object())
    monkeypatch.setattr(agent, "_chat_header_frame", lambda: None if case == "missing" else (1, "chat"))
    monkeypatch.setattr(agent, "_outbound_snapshot", MagicMock(side_effect=[{}, {"4": "报名信息"}]))
    monkeypatch.setattr(agent.win, "tap", MagicMock(), raising=False)
    monkeypatch.setattr(agent.win, "hotkey", MagicMock(), raising=False)

    def sender(_store, term, body, *, expect_id, verify_db, log):
        assert term == store.names[PEER] and expect_id == CID
        log("步骤0 前台就位")
        agent.win.hotkey("ctrl", "v")
        agent.win.tap("enter")
        log("步骤1 已回车进入会话")
        if case == "switch":
            monkeypatch.setattr(agent, "_chat_header_frame", lambda: (1, "other"))
        agent.win.hotkey("ctrl", "v")
        log("步骤3 输入框校验通过")
        if case == "before-enter":
            monkeypatch.setattr(agent, "_chat_header_frame", lambda: (1, "other"))
        agent.win.tap("enter")
        return {"ok": True, "conversation_id": CID}

    agent.core_send.send.side_effect = sender
    evidence = {}
    result = agent._send_text(store, store.names[PEER], CID, "报名信息", route="auto",
                              recovery_dispatch=case != "initial", verified_followup=case != "initial",
                              message_id="3", log_fn=MagicMock(), evidence=evidence)
    assert bool(evidence.get("heading_before_paste")) == (case == "initial")
    assert result[0] == ("sent" if case == "stable" else "blocked")
    assert agent.win.tap.call_count == (2 if case == "stable" else 1)
    assert agent.win.hotkey.call_count == (2 if case in ("stable", "before-enter") else 1)


@pytest.mark.parametrize("case", [
    "auto", "reviewed-old", "unreviewed-old", "again", "newer", "human", "other-chat",
    "unverified-prior", "takeover", "paused", "collision", "changed-job", "unknown",
    "expired", "next-day", "before-paste", "deferred", "attachment", "reviewed-dialog", "twice-auto",
])
def test_private_followup_after_pre_paste_veto(client, monkeypatch, tmp_path, case):
    agent, store, ledger = client
    now = int(time.mktime((*time.localtime()[:3], 16, 0, 0, 0, 0, -1)))
    monkeypatch.setattr(agent.time, "time", lambda: now)
    name = store.names[PEER]
    prior = "周三上午有面试，你方便过来吗？"
    draft = "麻烦发一下姓名和手机号，我帮你登记预约。"
    ledger.queue_context(ACCOUNT, "before")
    assert ledger.record_incoming(message(1, now - 140, text="明天面试吗"))
    ledger.mark_sent(1, CID, "Agent", prior, verified=case != "unverified-prior")
    store.add(message(2, now - 110, sender=ACCOUNT, text=prior))
    incoming = {**message(3, now - 40, text="好的，明天有时间"), "conv_name": name}
    store.add(incoming)
    assert ledger.record_incoming(incoming)
    cfg = {**CFG, "cooldown": 0, "_reply_mode_enabled": True}
    brain = MagicMock(reply_provider="agent")
    brain.plan_identity.return_value = {"position_id": 1}
    brain.flow.return_value = {"nodes": []}
    brain.chat.return_value = {"ok": True, "reply": draft, "parts": [draft], "medias": [],
                               "scene": "Agent", "trace_id": "original"}
    monkeypatch.setattr(agent, "_brain", brain)
    monkeypatch.setattr(agent, "_recipient_binding_enabled", True)
    monkeypatch.setattr(agent, "_check_reply_mode", lambda *_: True)
    monkeypatch.setattr(agent, "find_data_dir", lambda: store.data_dir)
    monkeypatch.setattr(agent, "_flow_state", agent.flow_state_mod.FlowState(tmp_path / "flow.db"))
    monkeypatch.setattr(agent, "GREET_STATE", tmp_path / ".greeted.json")
    agent._save_greeted({CID})
    monkeypatch.setattr(agent.remote_cfg, "recipient_binding_account_active", lambda account: account == ACCOUNT)
    monkeypatch.setattr(agent.remote_cfg, "recipient_bindings", lambda *_: {})
    monkeypatch.setattr(agent.remote_cfg, "takeover_sessions", set)
    monkeypatch.setattr(agent.remote_cfg, "abandoned_sessions", set)
    monkeypatch.setattr(agent.core_send, "split_media_marks", lambda body: (body, []))
    sent = []

    def send(_store, recipient, cid, body, **options):
        assert (recipient, cid, body) == (name, CID, draft)
        sent.append(body)
        if len(sent) == 1 or case == "again":
            if case != "unknown":
                options["evidence"].update(unsent=True, heading_before_paste=case not in (
                    "unreviewed-old", "reviewed-old", "reviewed-dialog", "twice-auto"))
            return "blocked", agent._RECIPIENT_BLOCKED, ""
        assert options["dispatch_guard"]()
        if case == "deferred":
            options["evidence"].update(unsent=True, deferred="round_changed")
            return "blocked", agent._RECOVERY_ROUND_CHANGED, ""
        if case == "before-paste":
            store.add(message(4, now, sender=ACCOUNT, text="已人工回复"))
            assert not options["authorize_before_paste"]()
            return "blocked", agent._RECIPIENT_BLOCKED, ""
        assert options["authorize_before_paste"]() and options["authorize"]()
        store.add(message(4, now, sender=ACCOUNT, text=body))
        return "sent", "confirmed", "4"

    monkeypatch.setattr(agent, "_send_text", send)
    assert agent.drain(store, cfg)["blocked"] == 1
    assert sent == [draft]
    now += 5400 if case.endswith("-old") or case == "reviewed-dialog" else 20
    if case in ("reviewed-dialog", "twice-auto"):
        assert ledger.queue_reply_recovery(CID, "3", operator="reviewer", reason="pre-paste verified",
                                           title_recovery=True) == "queued"
        assert ledger.begin_reply_attempt("3", CID, "Agent", draft)
        ledger.mark_held(3, CID, agent._RECIPIENT_BLOCKED, "Agent")
        operator = "reviewer" if case == "reviewed-dialog" else "自动补回"
        assert ledger.queue_reply_recovery(CID, "3", operator=operator, reason="verified no Enter after dialog",
                                           title_recovery=True) == "queued"
    elif case == "reviewed-old":
        assert ledger.queue_reply_recovery(CID, "3", operator="reviewer", reason="pre-paste verified",
                                           title_recovery=True) == "queued"
    if case == "newer":
        store.add(message(4, now, text="我刚才已经登记了"))
    if case == "human":
        store.add(message(4, now, sender=ACCOUNT, text="已经登记了"))
    if case == "other-chat":
        store.add(message(4, now, cid="S:self_account_other", sender=ACCOUNT, text=draft))
    if case == "takeover":
        monkeypatch.setattr(agent.remote_cfg, "takeover_sessions", lambda: {CID})
    if case == "paused":
        item = ledger.queue_snapshot(ACCOUNT)["items"][0]
        with ledger._welcome_conn() as db:
            db.execute("""INSERT INTO reply_queue_overrides(account_id,conv_id,version,paused)
                          VALUES (?,?,?,1)""", (ACCOUNT, CID, item["version"]))
    if case == "collision":
        store.names["other"] = name
    if case == "changed-job":
        brain.plan_identity.return_value = {"position_id": 2}
    if case == "attachment":
        with ledger._welcome_conn() as db:
            db.execute("UPDATE reply_plans SET response_json=json_set(response_json,'$.medias',json_array('file'))")
    if case in ("next-day", "expired"):
        now += 86400 if case == "next-day" else 610
    restarted = load_reply_store(tmp_path / "reply.db")
    restarted.queue_context(ACCOUNT, "after")
    monkeypatch.setattr(agent, "rlog", restarted)
    restarted.recover_interrupted_replies()
    result = agent.drain(store, cfg)
    delivered = case in ("auto", "reviewed-old", "reviewed-dialog")
    assert result["sent"] == int(delivered)
    now += 30
    agent.drain(store, cfg)
    assert len(sent) == (2 if delivered or case in ("again", "before-paste", "deferred") else 1)
    brain.chat.assert_called_once()
    if case in ("auto", "reviewed-old", "again"):
        assert len(restarted.recent_reply_recoveries()) == 1
        assert restarted.recent_reply_recoveries()[0]["outcome"] == ("held" if case == "again" else "sent")


@pytest.mark.parametrize("changed", [None, "late-outbound", "before-enter", "newer-inbound", "newer-attachment", "name-changed", "db-moved", "parser-error", "location-card", "invalid-card", "marker-name", "marker-address", "overflow-card"])
def test_reviewed_title_recovery_reaches_resident_send_only_for_same_unanswered_turn(client, monkeypatch, tmp_path, changed):
    agent, store, ledger = client
    stamp = int(time.time()) - 4 * 3600
    name = store.names[PEER]
    inbound = {**message(1, stamp, text="\u5c97\u4f4d\u5728\u54ea\u91cc"), "conv_name": name}
    store.add(inbound)
    assert ledger.record_incoming(inbound)
    ledger.mark_held(1, CID, agent._RECIPIENT_BLOCKED, "Agent")
    assert ledger.queue_reply_recovery(CID, "1", reason="verified", operator="ops", title_recovery=True) == "queued"
    brain = MagicMock(reply_provider="agent")
    brain.flow.return_value = {"nodes": []}
    brain.chat.return_value = {"ok": True, "reply": "Office address", "trace_id": "reply-trace"}
    send = MagicMock(return_value=("sent", "confirmed", "3"))
    monkeypatch.setattr(agent, "_brain", brain)
    monkeypatch.setattr(agent, "_guard_recipient", True)
    monkeypatch.setattr(agent, "_send_text", send)
    def split_media(text):
        media = re.findall(r"【(图片|视频):([^】]{1,80})】", text)
        return text, media
    monkeypatch.setattr(agent.core_send, "split_media_marks", split_media)
    monkeypatch.setattr(agent, "find_data_dir", lambda: store.data_dir)
    monkeypatch.setattr(agent, "_flow_state", agent.flow_state_mod.FlowState(tmp_path / "flow.db"))
    monkeypatch.setattr(agent, "GREET_STATE", tmp_path / ".greeted.json")
    monkeypatch.setattr(agent.remote_cfg, "takeover_sessions", set)
    monkeypatch.setattr(agent.remote_cfg, "abandoned_sessions", set)
    if changed == "late-outbound":
        def response_after_outbound(*args, **kwargs):
            store.add(message(2, stamp + 1, sender=ACCOUNT))
            return brain.chat.return_value
        brain.chat.side_effect = response_after_outbound
    if changed == "before-enter":
        def send_after_outbound(*args, authorize, **kwargs):
            store.add(message(2, stamp + 1, sender=ACCOUNT))
            assert not authorize()
            return "blocked", agent._RECIPIENT_BLOCKED, ""
        send.side_effect = send_after_outbound
    if changed == "newer-inbound":
        store.add(message(2, stamp + 1))
    if changed == "newer-attachment":
        store.add(message(2, stamp + 1, kind=101, text="image payload"))
    if changed == "name-changed":
        store.names[PEER] = "Changed title"
    if changed == "db-moved":
        def refresh_during_update():
            db = store.data_dir / "message.db"
            old_stamp = db.stat().st_mtime_ns
            os.utime(db, ns=(old_stamp, old_stamp + 1_000_000_000))
            return {"failed": 0}
        monkeypatch.setattr(store, "refresh", refresh_during_update)
    if changed == "parser-error":
        monkeypatch.setattr(agent.core_send, "split_media_marks", MagicMock(side_effect=ValueError))
    if changed in ("location-card", "invalid-card", "marker-name", "marker-address", "overflow-card"):
        brain.chat.return_value["location_card"] = {
            "lng": 10**1000 if changed == "overflow-card" else 113.3,
            "lat": 123.1 if changed == "invalid-card" else 23.1,
            "name": "Interviews", "address": "100 Main St",
        }
    if changed == "marker-name":
        brain.chat.return_value["location_card"]["name"] += "【图片:injected】"
    if changed == "marker-address":
        brain.chat.return_value["location_card"]["address"] += "【视频:injected】"
    native_card = MagicMock()
    send_media = MagicMock()
    monkeypatch.setattr(agent, "_send_location_to_recipient", native_card)
    monkeypatch.setattr(agent, "_send_media", send_media)

    cfg = {**CFG, "cooldown": 0}
    if changed == "location-card":
        cfg["_reply_mode_enabled"] = True
        brain.plan_identity.return_value = {"provider": "agent"}
        monkeypatch.setattr(agent, "_check_reply_mode", lambda *_: True)
        monkeypatch.setattr(agent, "_location_outbound", lambda *_: {})
        monkeypatch.setattr(agent, "_last_reply_at", 0)
        def deliver(_store, _name, cid, body, *, authorize, **kwargs):
            assert authorize()
            if not body:
                return "ready", "", ""
            store.add(message(2, int(time.time()), sender=ACCOUNT, text=body))
            return "sent", "confirmed", cid + ":2"
        send.side_effect = deliver
        def dispatch_card(_store, cid, point, before, anchor, allowed, enter):
            assert allowed() and enter()
            assert point == brain.chat.return_value["location_card"]
            return "sent", "已回读", cid + ":3"
        native_card = MagicMock(side_effect=dispatch_card)
        monkeypatch.setattr(agent, "_send_opening_card", native_card)
    result = agent.drain(store, cfg)
    if changed == "location-card":
        assert [call.args[3] for call in send.call_args_list] == ["Office address"]
        assert ledger.active_reply_deliveries(ACCOUNT)[0]["step"] == 1
        monkeypatch.setattr(agent, "_last_reply_at", 0)
        assert agent._resume_reply_deliveries(store, cfg, ACCOUNT)
        assert not agent._resume_reply_deliveries(store, cfg, ACCOUNT)
        assert [call.args[3] for call in send.call_args_list] == ["Office address", ""]
        native_card.assert_called_once()
        assert ledger.recent()[0]["status"] == "sent"
        return
    brain.opening.assert_not_called()
    native_card.assert_not_called()
    send_media.assert_not_called()
    if changed:
        assert send.call_count == (1 if changed == "before-enter" else 0)
        assert result["blocked"] == 1
        assert ledger.recent()[0]["status"] == "held"
    else:
        assert result["sent"] == 1
        body = "Office address"
        assert send.call_args.args[1:] == (name, CID, body)
        assert send.call_args.kwargs["authorize"]()
        assert ledger.recent()[0]["last_step"] == "sent-confirmed"
        assert agent.drain(store, {**CFG, "cooldown": 0})["sent"] == 0
        send.assert_called_once()
