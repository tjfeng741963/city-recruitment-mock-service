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
from contextlib import closing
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


def test_reply_delivery_resumes_card_after_text_without_replaying_text(agent, monkeypatch):
    account, cid, mid = "self", "S:self_peer", "20"
    cfg = {**CFG, "target": "all"}
    now = [1700.0]
    loc = {"name": "正门", "address": "地址", "lng": 113.2, "lat": 23.8}
    agent.rlog.queue_context(account, "worker")
    agent.rlog.record_incoming({"id": mid, "conv_id": cid, "conv_name": "Customer", "text": "发个位置",
                                "time": 1690, "type": 2})
    parts = [{"kind":"text", "body":"正门地址"}, {"kind":"location", "card":loc}]
    assert agent.rlog.stage_reply_delivery(account, cid, mid, "intent", "trace", "Agent", parts)
    store = MagicMock()
    rows = [(20, 1690, "peer", 2, "发个位置")]
    monkeypatch.setattr(agent, "_delivery_history", lambda *args, **kwargs: list(rows))
    monkeypatch.setattr(agent, "_reply_plan_identity", lambda *_: "intent")
    monkeypatch.setattr(agent, "_reply_source_identity", lambda: ("agent", "version"))
    monkeypatch.setattr(agent, "_recipient_term_for_send", lambda *_, allow_session=True: "Customer")
    monkeypatch.setattr(agent, "_recipient_search_term", lambda *_args, **_kwargs: "Customer")
    monkeypatch.setattr(agent, "time", MagicMock(time=lambda: now[0]))
    monkeypatch.setattr(agent, "_check_reply_mode", lambda *_: True)
    send = MagicMock(side_effect=[("sent", "", cid + ":21"), ("ready", "", "")])
    monkeypatch.setattr(agent, "_send_text", send)
    monkeypatch.setattr(agent, "_location_outbound", lambda *_: {})
    send_card = MagicMock(return_value=("sent", "", cid + ":22"))
    monkeypatch.setattr(agent, "_send_opening_card", send_card)

    assert agent._resume_reply_deliveries(store, cfg, account)
    assert agent.rlog.active_reply_deliveries(account)[0]["receipts"] == [cid + ":21"]
    agent.rlog.recover_interrupted_replies()
    rows.append((21, 1700, account, 2, "正门地址"))
    now[0] += 30
    assert agent._resume_reply_deliveries(store, cfg, account)
    assert [call.args[3] for call in send.call_args_list] == ["正门地址", ""]
    assert send.call_args.kwargs["open_only"]
    send_card.assert_called_once()
    assert agent.rlog.active_reply_deliveries(account) == []
    agent._brain.log_delivery.assert_called_once()


def test_held_picker_search_does_not_take_the_delivery_turn(agent, monkeypatch):
    account, first, second = "self", "S:self_first", "S:self_second"
    now = agent.time.time()
    cfg = {**CFG, "target": "all"}
    agent.rlog.queue_context(account, "worker")
    for cid, mid, peer in ((first, "20", "first"), (second, "30", "second")):
        agent.rlog.record_incoming({"id": mid, "conv_id": cid, "conv_name": peer, "text": "发个位置",
                                    "time": now - 10, "type": 2})
        assert agent.rlog.stage_reply_delivery(account, cid, mid, "intent", mid, "Agent", [
            {"kind": "location", "card": {"name": "正门", "address": "地址", "lng": 113.2, "lat": 23.8}}])
    agent.rlog.hold_picker_search(account, first, agent._picker_search_digest("First Customer"))
    monkeypatch.setattr(agent, "_delivery_history",
                        lambda store, owner, cid, mid, ts: [(int(mid), ts, cid.rsplit("_", 1)[-1], 2, "发个位置")])
    monkeypatch.setattr(agent, "_reply_plan_identity", lambda *_: "intent")
    monkeypatch.setattr(agent, "_reply_source_identity", lambda: ("agent", "version"))
    monkeypatch.setattr(agent, "_recipient_term_for_send",
                        lambda store, cid, **kw: "First Customer" if cid == first else "Second Customer")
    monkeypatch.setattr(agent, "_recipient_search_term", lambda store, peer, term, **kw: term)
    monkeypatch.setattr(agent, "_check_reply_mode", lambda *_: True)
    monkeypatch.setattr(agent, "_location_outbound", lambda *_: {})
    monkeypatch.setattr(agent, "_send_opening_card", MagicMock(return_value=("sent", "", second + ":31")))
    send_text = MagicMock(side_effect=lambda store, term, cid, body, **kw:
                          ("blocked", "held", "") if cid == first else ("ready", "", ""))
    monkeypatch.setattr(agent, "_send_text", send_text)

    assert agent._resume_reply_deliveries(MagicMock(), cfg, account)

    assert [call.args[2] for call in send_text.call_args_list] == [second]
    pending, = agent.rlog.active_reply_deliveries(account)
    assert (pending["conv_id"], pending["started_at"], pending["retries"]) == (first, 0, 0)


@pytest.mark.parametrize(("appointment", "followup", "keep_card", "permission"), [
    (True, "好的，谢谢！", True, "allow"),
    (True, "工厂工资按小时发吗", True, "allow"),
    (True, ("工资是你这边全部发还是工厂发？", "明白，谢谢提醒"), True, "allow"),
    (True, "工资是你这边全部发还是工厂发？我改天再来", False, None),
    (True, "是长白班还是两班倒？", True, "allow"),
    (True, "我不来面试了", False, None),
    (True, "工厂工资按小时发吗，我想改时间", False, None),
    (True, "工资不合适我就不参加了可以吗", False, None),
    (True, "好的，谢谢！", False, "hold"),
    (True, "好的，谢谢！", False, "retry"),
    (False, "好的，谢谢！", False, None),
])
def test_fresh_inbound_only_preserves_safe_appointment_card(agent, monkeypatch, appointment, followup, keep_card, permission):
    account, cid, mid = "self", "S:self_peer", "20"
    cfg = {**CFG, "target": "all"}
    now = 1700.0
    point = {"name": "正门", "address": "地址", "lng": 113.2, "lat": 23.8}
    agent.rlog.queue_context(account, "worker")
    agent.rlog.record_incoming({"id": mid, "conv_id": cid, "conv_name": "Customer", "text": "好的，可以",
                                "time": now - 10, "type": 2})
    monkeypatch.setattr(agent, "time", MagicMock(time=lambda: now))
    monkeypatch.setattr(agent.rlog.time, "time", lambda: now - 35)
    parts = [{"kind": "text", "body": "面试通知正文"},
             {"kind": "location", "card": point, "appointment_confirmation": appointment}]
    assert agent.rlog.stage_reply_delivery(account, cid, mid, "intent", "trace", "Agent", parts)
    assert agent.rlog.begin_delivery_part(account, cid, mid, 0, now - 30)
    assert agent.rlog.confirm_delivery_part(account, cid, mid, 0, cid + ":21")
    followups = (followup,) if isinstance(followup, str) else followup
    rows = [(20, 1690, "peer", 2, "好的，可以"), (21, 1693, account, 2, "面试通知正文")]
    rows.extend((22 + offset, 1695 + offset, "peer", 2, message) for offset, message in enumerate(followups))
    store = MagicMock()
    monkeypatch.setattr(agent, "_delivery_history", lambda *args, **kwargs: list(rows))
    monkeypatch.setattr(agent, "_reply_plan_identity", lambda *_: "intent")
    monkeypatch.setattr(agent, "_reply_source_identity", lambda: ("agent", "version"))
    monkeypatch.setattr(agent, "_recipient_term_for_send", lambda *_, allow_session=True: "Customer")
    monkeypatch.setattr(agent, "_recipient_search_term", lambda *_args, **_kwargs: "Customer")
    monkeypatch.setattr(agent, "_check_reply_mode", lambda *_: True)
    agent._brain.appointment_delivery_permission.return_value = permission
    send = MagicMock(return_value=("ready", "", ""))
    monkeypatch.setattr(agent, "_send_text", send)
    monkeypatch.setattr(agent, "_location_outbound", lambda *_: {})
    card_receipt = cid + f":{22 + len(followups)}"
    def send_card(*args):
        assert args[5]() and args[6]()  # Recheck the same history immediately before sending.
        return "sent", "已回读", card_receipt
    card = MagicMock(side_effect=send_card)
    monkeypatch.setattr(agent, "_send_opening_card", card)

    assert agent._resume_reply_deliveries(store, cfg, account) is keep_card
    assert card.call_count == int(keep_card)
    assert [call.args[3] for call in send.call_args_list] == ([""] if keep_card else [])
    assert len(agent.rlog.active_reply_deliveries(account)) == int(permission == "retry")
    assert agent._brain.appointment_delivery_permission.call_count == (2 if keep_card else int(permission is not None))
    if keep_card:
        agent._brain.log_delivery.assert_called_once_with("trace", "sent", session_key=cid, detail="已回读", message_id=card_receipt)


def test_readback_requires_unique_new_matching_outbound(agent):
    cid = "S:self_peer"
    prior = (21, 1700, "self", 2, "第一段")
    new = (22, 1720, "self", 2, "第二段")
    plan = {"receipts": [cid + ":21"], "started_at": 1720}
    part = {"kind": "text", "body": "第二段"}
    rows = [(20, 1690, "peer", 2, "你好"), prior]
    store = MagicMock()
    others = store._conn.return_value.execute.return_value
    others.fetchall.return_value = []
    assert agent._delivery_readback(store, rows, "self", cid, plan, part) == ""
    assert agent._delivery_readback(store, rows + [new], "self", cid, plan, part) == cid + ":22"
    assert agent._delivery_readback(store, rows + [new, (23, 1720, "self", 2, "第二段")], "self", cid, plan, part) == ""
    others.fetchall.return_value = [(2, "第二段")]
    assert agent._delivery_readback(store, rows + [new], "self", cid, plan, part) == ""


@pytest.mark.parametrize(("followup", "permission", "outcome"), [
    ("位置发一下", "allow", "partial"),
    ("", "allow", "sent"),
    ("", "allow_then_cancel", "delivery-waiting"),
    (None, "allow", "partial"),
    ("我不来面试了", "allow", "partial"),
    ("", "hold", "partial"),
    ("", "retry", "delivery-waiting"),
])
def test_new_inbound_before_notice_preserves_appointment_work(agent, monkeypatch, followup, permission, outcome):
    account, cid, mid, now = "self", "S:self_peer", "20", 1700
    cfg = {**CFG, "target": "all"}
    point = {"name": "正门", "address": "地址", "lng": 113.2, "lat": 23.8}
    agent.rlog.queue_context(account, "worker")
    monkeypatch.setattr(agent, "time", MagicMock(time=lambda: now))
    monkeypatch.setattr(agent.rlog.time, "time", lambda: now)
    agent.rlog.record_incoming({"id": mid, "conv_id": cid, "conv_name": "Customer", "text": "可以来",
                                "time": now - 10, "type": 2})
    parts = [{"kind": "text", "body": "面试通知正文"},
             {"kind": "location", "card": point, "appointment_confirmation": True}]
    assert agent.rlog.stage_reply_delivery(account, cid, mid, "intent", "trace", "Agent", parts)
    rows = [(20, now - 10, "peer", 2, "可以来")]
    if followup != "":
        rows.append((21, now - 8, "peer", 2 if followup else None, followup))
    def history(*args, include_unknown_type=False):
        return [row for row in rows if include_unknown_type or row[3] is not None]
    monkeypatch.setattr(agent, "_delivery_history", history)
    monkeypatch.setattr(agent, "_reply_plan_identity", lambda *_: "intent")
    monkeypatch.setattr(agent, "_reply_source_identity", lambda: ("agent", "version"))
    monkeypatch.setattr(agent, "_recipient_term_for_send", lambda *_, **kw: "Customer")
    monkeypatch.setattr(agent, "_recipient_search_term", lambda *_, **kw: "Customer")
    monkeypatch.setattr(agent, "_check_reply_mode", lambda *_: True)
    def check_permission(*args):
        if permission == "allow_then_cancel":
            if agent._brain.appointment_delivery_permission.call_count == 2:
                rows.append((22, now, "peer", 2, "我不来面试了"))
            return "allow"
        return permission
    agent._brain.appointment_delivery_permission.side_effect = check_permission
    def send(*args, **kwargs):
        assert kwargs["dispatch_guard"]()
        if permission == "allow_then_cancel":
            assert not kwargs["authorize"]()
            kwargs["evidence"]["unsent"] = True
            return "blocked", "面试安排已变化", ""
        assert kwargs["authorize"]()
        return "sent", "", cid + ":22"
    sender = MagicMock(side_effect=send)
    monkeypatch.setattr(agent, "_send_text", sender)

    attempted = outcome == "sent" or permission == "allow_then_cancel"
    assert agent._resume_reply_deliveries(MagicMock(), cfg, account) is attempted
    with closing(sqlite3.connect(agent.rlog.DB_PATH)) as con:
        state = con.execute("SELECT last_step,error FROM reply_log WHERE conv_id=? AND message_id=?", (cid, mid)).fetchone()
    if outcome == "sent":
        sender.assert_called_once()
        plan, = agent.rlog.active_reply_deliveries(account)
        assert plan["step"] == 1 and plan["receipts"] == [cid + ":22"]
    else:
        assert sender.call_count == int(permission == "allow_then_cancel")
        assert state[0] == outcome
        assert "面试" in state[1]
        if followup == "位置发一下":
            assert "等待 Win 核对当前私聊" in state[1]
            agent._brain.appointment_delivery_permission.assert_not_called()


def test_appointment_card_after_notice_sent_following_safe_question(agent):
    cid, now = "S:self_peer", 1700
    plan = {"step": 1, "parts": [{"kind": "text", "body": "面试通知正文"},
        {"kind": "location", "appointment_confirmation": True}], "receipts": [cid + ":22"]}
    rows = [(20, 1690, "peer", 2, "确认来面试"), (21, 1691, "peer", 2, "位置发一下"),
            (22, 1692, "self", 2, "面试通知正文"), (23, 1693, "peer", 2, "收到")]
    assert not agent._appointment_card_after_inbound(rows, "self", cid, plan, now)
    assert agent._appointment_card_after_inbound(rows, "self", cid, plan, now, for_reconciliation=True)
    assert not agent._appointment_card_after_inbound(rows[:-1] + [(23, 1693, "peer", 2, "我想换个时间")],
                                                    "self", cid, plan, now, for_reconciliation=True)


def test_catchup_opening_receipt_does_not_supersede_its_own_answer(agent, monkeypatch):
    account, cid, mid = "self", "S:self_peer", "20"
    now = 1700.0
    trigger = {"id": mid, "conv_id": cid, "conv_name": "Customer", "text": "有兼职吗",
               "time": now - 10, "type": 2}
    agent.rlog.queue_context(account, "worker")
    agent.rlog.record_incoming(trigger)
    agent.rlog.mark_held(mid, cid, agent.rlog.LEGACY_SEND_STALLED)
    assert agent.rlog.queue_catchup(account, cid, mid, now - 20)
    assert agent.rlog.begin_reply_attempt(mid, cid, "开场")
    agent.rlog.record_opening_evidence(cid, cid + ":21", mid, 1, "开场", [])
    assert agent.rlog.reopen_for_reply(mid, cid, catchup=True)
    assert agent.rlog.recent_reply_recoveries()[0]["finished_at"] is None

    store = MagicMock()
    rows = [(20, now - 10, "peer", 2, "有兼职吗"), (21, now - 5, account, 2, "开场")]
    monkeypatch.setattr(agent, "_delivery_history", lambda *_: rows.copy())
    monkeypatch.setattr(agent, "_reply_plan_identity", lambda *_: "intent")
    monkeypatch.setattr(agent, "_reply_source_identity", lambda: ("agent", "version"))
    monkeypatch.setattr(agent, "_recipient_term_for_send", lambda *_, allow_session=True: "Customer")
    monkeypatch.setattr(agent, "_recipient_search_term", lambda *_args, **_kwargs: "Customer")
    monkeypatch.setattr(agent, "_check_reply_mode", lambda *_: True)
    monkeypatch.setattr(agent, "time", MagicMock(time=lambda: now))
    monkeypatch.setattr(agent.rlog.time, "time", lambda: now)
    assert agent.rlog.stage_reply_delivery(account, cid, mid, "intent", "trace", "Agent",
                                          [{"kind":"text", "body":"可以了解这个岗位"}])

    def send(*args, **kwargs):
        assert kwargs["dispatch_guard"]()
        return "sent", "已回读", cid + ":22"

    send_text = MagicMock(side_effect=send)
    monkeypatch.setattr(agent, "_send_text", send_text)
    assert agent._resume_reply_deliveries(store, {**CFG, "target":"all"}, account)
    send_text.assert_called_once()
    assert agent.rlog.recent_reply_recoveries()[0]["outcome"] == "sent"


def test_legacy_search_recovery_waits_for_unique_alias_and_original_inbound(agent, monkeypatch):
    account, cid, mid = "self", "S:self_peer", "20"
    config = {**CFG, "target": "all"}
    agent.rlog.queue_context(account, "worker")
    agent.rlog.record_incoming({"id": mid, "conv_id": cid, "conv_name": "Z.", "text": "岗位还有吗",
                                "time": agent.time.time(), "type": 2})
    agent.rlog.mark_held(mid, cid, "搜索词过短（2 个 ASCII 字符），企微搜索会命中多个联系人，改人工处理")
    store = MagicMock()
    store.self_id.return_value = account
    term = MagicMock(return_value=("", "", False))
    unanswered = MagicMock(return_value=False)
    monkeypatch.setattr(agent, "_recipient_search_choice", term)
    monkeypatch.setattr(agent, "_catchup_still_unanswered", unanswered)
    monkeypatch.setattr(agent, "_flow_store", dict)

    agent._restore_catchup(store, config, account)
    assert not agent.rlog.pending()
    unanswered.assert_not_called()

    term.return_value = ("VerifiedRemark", "VerifiedRemark", False)
    agent._restore_catchup(store, config, account)
    assert not agent.rlog.pending()

    unanswered.return_value = True
    agent._restore_catchup(store, config, account)
    assert [row["message_id"] for row in agent.rlog.pending()] == [mid]
    agent.core_send.send.assert_not_called()


@pytest.mark.parametrize("blocker", [None, "later-outbound", "unknown-record", "reverse-id", "different-second",
                                   "changed-wal", "ambiguous", "quarantined", "disabled"])
def test_restart_reconciliation_reads_history_without_sending_or_requeueing(agent, monkeypatch, tmp_path, blocker):
    account, cid, mid = "self", "S:self_peer", "20"
    stamp = int(agent.time.time()) - 20
    bridge = MagicMock(device_code="test")
    worker = agent.RuntimeHeartbeat(bridge)
    worker.observe("online", account, "ready")
    agent.rlog.record_incoming({"id": mid, "conv_id": cid, "conv_name": "Customer", "text": "岗位还有吗",
                                "time": stamp, "type": 2})
    assert agent.rlog.mark_recipient_blocked(mid, cid, agent.rlog.RECIPIENT_ALIAS_MISSING)
    [item] = agent.rlog.queue_snapshot(account)["items"]
    bridge._request.return_value = {"controls": [{"id": "reconcile-1", "action": "reconcile_reply",
        "account_id": account, "epoch": worker.queue_epoch, "conv_id": cid, "version": item["version"],
        "operator_id": 7, "created_at": agent.time.time() * 1000}]}
    worker.sync_queue()
    assert not agent.rlog.queue_receipts(account, worker.queue_epoch)
    assert not agent.rlog.pending()

    source = tmp_path / "message.db"
    with closing(sqlite3.connect(source)) as connection, connection:
        connection.execute("""CREATE TABLE message_table(conversation_id TEXT,message_id INTEGER,
            send_time INTEGER,sender_id TEXT,content_type INTEGER,content TEXT)""")
        connection.execute("INSERT INTO message_table VALUES (?,?,?,?,?,?)",
                           (cid, 20, stamp + int(blocker == "different-second"), "peer", 2, "岗位还有吗"))
        if blocker in ("later-outbound", "unknown-record", "reverse-id"):
            connection.execute("INSERT INTO message_table VALUES (?,?,?,?,?,?)",
                               ("S:peer_self" if blocker == "reverse-id" else cid, 21, stamp, account,
                                None if blocker == "unknown-record" else 2, "人工回复"))
    store = MagicMock(data_dir=tmp_path, _delivery_signature="test-database")
    store.self_id.return_value = account
    store._conn.side_effect = lambda db_name: sqlite3.connect(source)
    monkeypatch.setattr(agent, "find_data_dir", lambda: tmp_path)
    signature = iter(["test-database", "database-changed"])
    monkeypatch.setattr(agent, "wal_signature", lambda *_:
                        next(signature, "database-changed") if blocker == "changed-wal" else "test-database")
    monkeypatch.setattr(agent, "_recipient_binding_enabled", False)
    monkeypatch.setattr(agent, "_recipient_search_choice", lambda *_, **__:
                        ("", "", True) if blocker == "ambiguous" else ("Customer", "Customer", False))
    monkeypatch.setattr(agent, "_flow_store", dict)
    monkeypatch.setattr(agent, "_reply_source_identity", lambda: ("agent", "version"))
    if blocker == "quarantined":
        agent.rlog.hold_misrouted_search(account, "peer", agent._picker_search_digest("Customer"))

    worker.reconcile_replies(store, {**CFG, "target": "all"}, enabled=blocker != "disabled")
    [receipt] = agent.rlog.queue_receipts(account, worker.queue_epoch)
    assert receipt["status"] == "rejected"
    if not blocker:
        assert "原私聊记录未见回复" in receipt["reason"]
        assert "不能确认企微当前打开的私聊" in receipt["reason"]
    if blocker in ("later-outbound", "unknown-record", "reverse-id", "different-second", "changed-wal"):
        assert "原来信无法核对，或其后已有其他消息" in receipt["reason"]
    assert not agent.rlog.pending()
    assert agent.rlog.queue_snapshot(account)["items"][0]["state"] == "held"
    agent.core_send.send.assert_not_called()


@pytest.mark.parametrize("case", ["exact-contact-remark", "already-replied", "reversed-human-reply",
                                  "reversed-newer-inbound", "managed-session-only"])
def test_two_hour_catchup_uses_only_a_searchable_account_peer_remark(agent, monkeypatch, tmp_path, case):
    account, peer, mid = "self", "customer_with_underscores", "20"
    cid = f"S:{account}_{peer}"
    stamp = int(agent.time.time()) - 2 * 3600
    agent.rlog.queue_context(account, "worker")
    assert agent.rlog.record_incoming({"id": mid, "conv_id": cid, "conv_name": "Z.",
                                       "text": "岗位还有吗", "time": stamp, "type": 2})
    assert agent.rlog.mark_recipient_blocked(mid, cid, agent._RECIPIENT_BLOCKED)

    with closing(sqlite3.connect(tmp_path / "user.db")) as conn, conn:
        conn.execute("CREATE TABLE external_user_relation_v3(user_id,real_remarks,remarks)")
        if case != "managed-session-only":
            conn.execute("INSERT INTO external_user_relation_v3 VALUES (?, ?, ?)", (peer, "ExistingUniqueAlias", ""))
    with closing(sqlite3.connect(tmp_path / "message.db")) as conn, conn:
        conn.execute("CREATE TABLE message_table(conversation_id,sender_id,send_time,message_id,content_type,content)")
        conn.execute("INSERT INTO message_table VALUES (?,?,?,?,?,?)", (cid, peer, stamp, int(mid), 2, "岗位还有吗"))
        if case == "already-replied":
            conn.execute("INSERT INTO message_table VALUES (?,?,?,?,?,?)", (cid, account, stamp + 1, 21, 2, "人工已回复"))
        if case in ("reversed-human-reply", "reversed-newer-inbound"):
            sender = account if case == "reversed-human-reply" else peer
            conn.execute("INSERT INTO message_table VALUES (?,?,?,?,?,?)",
                         (f"S:{peer}_{account}", sender, stamp + 1, 21, 2, "后续聊天"))

    store = MagicMock(data_dir=tmp_path)
    store._conn.side_effect = lambda name: sqlite3.connect(tmp_path / name)
    store.self_id.return_value = account
    store.refresh.return_value = {"failed": 0}
    store.contacts.return_value = {} if case == "managed-session-only" else {peer: "ExistingUniqueAlias"}
    store.sessions.return_value = [{"id": cid, "name": "ExistingUniqueAlias"}]
    monkeypatch.setattr(agent, "find_data_dir", lambda: tmp_path)
    monkeypatch.setattr(agent, "_flow_store", dict)
    monkeypatch.setattr(agent, "_recipient_binding_enabled", True)
    monkeypatch.setattr(agent.remote_cfg, "recipient_binding_account_active", lambda current: current == account)
    monkeypatch.setattr(agent.remote_cfg, "recipient_bindings", lambda _: {})
    monkeypatch.setattr(agent.remote_cfg, "takeover_sessions", set)
    monkeypatch.setattr(agent.remote_cfg, "abandoned_sessions", set)

    for _ in range(2):
        agent._restore_catchup(store, {**CFG, "target": "all"}, account)

    expected = [(mid, "catchup-queued")] if case == "exact-contact-remark" else []
    assert [(row["message_id"], row["last_step"]) for row in agent.rlog.pending()] == expected
    assert len(agent.rlog.recent_reply_recoveries()) == len(expected)
    agent.core_send.send.assert_not_called()


@pytest.mark.parametrize(("opening", "reverse_evidence", "expected_step"), [
    pytest.param(True, "", "name-recovery-queued", id="welcome-without-history"),
    pytest.param(True, "human", "", id="welcome-after-human-reply"),
    pytest.param(True, "unknown", "", id="welcome-after-uncertain-opening"),
    pytest.param(False, "", "name-recovery-queued", id="original-inbound-unanswered"),
    pytest.param(False, "human", "", id="inbound-after-human-reply"),
    pytest.param(False, "newer-inbound", "", id="inbound-superseded-by-newer-message"),
])
def test_recipient_recovery_reads_both_participant_orders(agent, monkeypatch, tmp_path,
                                                          opening, reverse_evidence, expected_step):
    account, peer = "self", "customer_with_underscores"
    cid, reverse = f"S:{account}_{peer}", f"S:{peer}_{account}"
    stamp = int(agent.time.time()) - 30
    mid, kind, body = (f"contact-added:{cid}", 1011, "") if opening else ("20", 2, "岗位还有吗")
    agent.rlog.queue_context(account, "worker")
    assert agent.rlog.record_incoming({"id": mid, "conv_id": cid, "conv_name": "Z.",
                                       "text": body, "time": stamp, "type": kind})
    assert agent.rlog.mark_recipient_blocked(mid, cid, agent._RECIPIENT_BLOCKED)

    if reverse_evidence == "unknown":
        other_mid = f"contact-added:{reverse}"
        assert agent.rlog.record_incoming({"id": other_mid, "conv_id": reverse, "conv_name": "Z.",
                                           "text": "", "time": stamp + 1, "type": 1011})
        assert agent.rlog.begin_reply_attempt(other_mid, reverse, "开场", "招聘开场")
        assert agent.rlog.has_unconfirmed_opening(reverse)

    with closing(sqlite3.connect(tmp_path / "user.db")) as conn, conn:
        conn.execute("CREATE TABLE external_user_relation_v3(user_id,real_remarks,remarks)")
        conn.execute("INSERT INTO external_user_relation_v3 VALUES (?,?,?)", (peer, "ExistingUniqueAlias", ""))
    with closing(sqlite3.connect(tmp_path / "message.db")) as conn, conn:
        conn.execute("CREATE TABLE message_table(conversation_id,sender_id,send_time,message_id,content_type,content)")
        if not opening:
            conn.execute("INSERT INTO message_table VALUES (?,?,?,?,?,?)", (cid, peer, stamp, int(mid), kind, body))
        if reverse_evidence in {"human", "newer-inbound"}:
            sender, text = (account, "人工已回复") if reverse_evidence == "human" else (peer, "再问一个问题")
            conn.execute("INSERT INTO message_table VALUES (?,?,?,?,?,?)", (reverse, sender, stamp + 1, 21, 2, text))

    store = MagicMock(data_dir=tmp_path)
    store._conn.side_effect = lambda name: sqlite3.connect(tmp_path / name)
    store.self_id.return_value = account
    store.contacts.return_value = {peer: "ExistingUniqueAlias"}
    store.sessions.return_value = [{"id": cid, "name": "ExistingUniqueAlias"}]
    monkeypatch.setattr(agent, "GREET_STATE", tmp_path / ".greeted.json")
    monkeypatch.setattr(agent, "find_data_dir", lambda: tmp_path)
    monkeypatch.setattr(agent.remote_cfg, "takeover_sessions", set)
    monkeypatch.setattr(agent.remote_cfg, "abandoned_sessions", set)

    for _ in range(2):
        agent._recover_missing_direct_names(store, {**CFG, "target": "all"}, account)

    rows = [(row["message_id"], row["last_step"]) for row in agent.rlog.pending()]
    assert rows == ([(mid, expected_step)] if expected_step else [])
    agent.core_send.send.assert_not_called()


@pytest.mark.parametrize(("evidence", "expected"), [
    ("sending", True), ("partial", True), ("unknown-at-inbound", True), ("older-unknown", False),
    ("older-unconfirmed-opening", True), ("older-opening-with-receipt", False), ("active-welcome", True),
])
def test_alternate_conversation_ledger_vetoes_recipient_recovery(agent, monkeypatch, evidence, expected):
    account, peer, mid = "self", "peer", "20"
    cid, reverse = f"S:{account}_{peer}", f"S:{peer}_{account}"
    stamp = 1700
    records = agent.rlog
    attempt_at = stamp - 1 if evidence.startswith("older-") else stamp
    monkeypatch.setattr(records.time, "time", lambda: attempt_at)
    records.queue_context(account, "worker")
    assert records.record_incoming({"id": mid, "conv_id": reverse, "conv_name": "Customer",
                                    "text": "岗位还有吗", "time": stamp - 5, "type": 2})
    if evidence == "active-welcome":
        records.begin_welcome(reverse, mid, False)
    else:
        scene = "开场" if "opening" in evidence else "Agent"
        assert records.begin_reply_attempt(mid, reverse, scene, "招聘信息")
        if evidence != "sending":
            records.mark_unknown(mid, reverse, "未确认送达", scene, "招聘信息", partial=evidence == "partial")
        if evidence == "older-opening-with-receipt":
            assert records.record_opening_evidence(
                reverse, reverse + ":21", mid, 1, "招聘信息", [(2, "version", stamp, "sent", reverse + ":22")],
            )

    assert records.recipient_recovery_other_order_uncertain(reverse, stamp) is expected
    assert not records.recipient_recovery_other_order_uncertain(cid, stamp)


@pytest.mark.parametrize("kind", [38, 2, 1011])
def test_alias_missing_hold_can_catch_up_without_text_only_for_location(agent, kind):
    account, peer = "self", "peer"
    cid = f"S:{account}_{peer}"
    stamp = int(agent.time.time()) - 7200
    mid = f"contact-added:{cid}" if kind == 1011 else "20"
    records = agent.rlog
    records.queue_context(account, "worker")
    assert records.record_incoming({"id": mid, "conv_id": cid, "conv_name": "Z.",
                                    "text": "", "time": stamp, "type": kind})
    records.mark_held(mid, cid, agent._RECIPIENT_ALIAS_MISSING)

    candidates = records.catchup_candidates(account, stamp - 1)
    assert [row["message_id"] for row in candidates] == ([mid] if kind == 38 else [])
    assert records.queue_catchup(account, cid, mid, stamp - 1) is (kind == 38)
    assert not records.queue_catchup(account, cid, mid, stamp - 1)


def _status_of(records):
    rows = records.recent(5)
    return {r["message_id"]: r["status"] for r in rows}.get("10")


def test_waiting_for_opening_configuration_does_not_count_as_retry(agent, monkeypatch):
    store = MagicMock()
    agent._brain.opening.return_value = {"ok": False, "pending": True}
    tick = [10.0]
    monkeypatch.setattr(agent.time, "monotonic", lambda: tick[0])
    agent.drain(store, CFG)
    tick[0] += 65
    agent.drain(store, CFG)
    assert _status_of(agent.rlog) == "pending"
    agent.core_send.send.assert_not_called()


def test_desktop_lost_after_round_preflight_leaves_inbound_pending(agent, monkeypatch):
    monkeypatch.setattr(agent, "desktop_send_ready",
                        lambda route: (True, "") if route == "health" else (False, "企微窗口未就绪"))
    with monkeypatch.context() as patch:
        patch.setattr(agent, "_opening_needed", lambda *_args: False)
        for _ in range(4):
            agent.drain(MagicMock(), CFG)
    row = next(row for row in agent.rlog.recent(5) if row["message_id"] == "10")
    assert (row["status"], row["attempts"]) == ("pending", 0)
    agent.core_send.send.assert_not_called()


def test_actual_send_failures_still_stop_after_three_attempts(agent, monkeypatch):
    monkeypatch.setattr(agent, "_opening_needed", lambda *_args: False)
    agent.core_send.send.return_value = {"ok": False, "detail": "抢不到前台，已中止"}
    for _ in range(4):
        agent.drain(MagicMock(), CFG)
    assert _status_of(agent.rlog) == "held"
    assert agent.core_send.send.call_count == 3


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
    # 第二轮会把上一轮 failed 的第 10 条补发；但每轮只允许真正发出 1 条
    # （连发第 2 条会让企微退回登录页，2026-12-09 三次实测），
    # 所以第 11 条要留到第三轮。
    stats = agent.drain(MagicMock(), CFG)
    assert stats["sent"] == 1
    assert agent._consecutive_send_failures == 0
    assert _status_of(agent.rlog) == "sent"
    assert [row["message_id"] for row in agent.rlog.pending(include_failed=True)] == ["11"]

    stats = agent.drain(MagicMock(), CFG)
    assert stats["sent"] == 1
    assert agent.rlog.pending(include_failed=True) == []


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
    ("appointment_type_zero", "sent"),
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
        rows if case == "appointment_type_zero" else [(mid, payload, cid) for mid, payload in rows],
    ]
    heading = (1, b"heading")
    monkeypatch.setattr(agent, "_recipient_heading", lambda: heading)
    monkeypatch.setattr(agent, "_recognize_recipient_heading", lambda *_: "Dark")
    private_notice = case == "appointment_type_zero"
    if private_notice:
        monkeypatch.setattr(agent, "_recipient_search_field", MagicMock(side_effect=[(1, b"old"), (1, b"new"), (1, b"new"), None]))
        monkeypatch.setattr(agent, "_verified_recipient_heading", lambda *_: True)
        agent._recipient_binding_enabled = True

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
    actual, _, outbound_id = agent._send_text(store, "Dark", cid, body,
        route="appointment_notice" if private_notice else "opening", log_fn=MagicMock(),
        authorize=(lambda: True) if private_notice else None)
    assert actual == status
    assert outbound_id == (cid + ":42" if status == "sent" else "")
    agent.core_send.send.assert_called_once()
    if private_notice:
        outbound_queries = [call.args for call in c.execute.call_args_list if "SELECT message_id,content" in call.args[0]]
        assert len(outbound_queries) == 2
        assert all("content_type IN (0, 2, 573)" in sql and params == (cid, "self")
                   for sql, params in outbound_queries)
