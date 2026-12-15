"""New WeChat contacts trigger existing greetings; no desktop APIs run here."""
from __future__ import annotations

import sqlite3
import struct
from pathlib import Path
from unittest.mock import MagicMock

import pytest

from tests.agent_loader import load_autopilot, load_reply_store, stub_text_readback


@pytest.fixture
def agent(tmp_path, monkeypatch):
    module = load_autopilot()
    module.rlog = load_reply_store(tmp_path / "reply.db")
    module.log = MagicMock()
    module._brain = MagicMock()
    module._brain.reply_provider = "agent"
    module._brain.flow.return_value = {"nodes": [], "version": 0}
    module._brain.opening.return_value = {"ok": True, "items": [
        {"seq": 1, "kind": "text", "content": "Custom first", "delay_ms": 3500},
        {"seq": 2, "kind": "text", "content": "Custom second", "delay_ms": 2000},
    ]}
    module._flow_state = module.flow_state_mod.FlowState(tmp_path / "flow.db")
    module._last_reply_at = 0
    module._consecutive_send_failures = 0
    monkeypatch.setattr(module, "GREET_STATE", tmp_path / ".greeted.json")
    monkeypatch.setattr(module.remote_cfg, "takeover_sessions", lambda: set())
    monkeypatch.setattr(module.remote_cfg, "abandoned_sessions", lambda: set())
    monkeypatch.setattr(module.time, "sleep", MagicMock())
    stub_text_readback(module, monkeypatch)
    module.core_send.send.side_effect = lambda store, name, body, **kw: {
        "ok": True, "conversation_id": kw["expect_id"], "detail": "isolated readback"}
    return module


@pytest.fixture
def store(tmp_path):
    path = tmp_path / "user.db"
    with sqlite3.connect(path) as con:
        con.executescript("CREATE TABLE wechat_contactV1(wxid TEXT PRIMARY KEY,name TEXT);"
                          "CREATE TABLE user_table(id TEXT PRIMARY KEY,name TEXT);")
    obj = MagicMock()
    obj.data_dir = tmp_path
    obj.self_id.return_value = "own"
    obj.sessions.return_value = []
    obj.recent.return_value = []
    obj._conn.side_effect = lambda name: sqlite3.connect(f"file:{path}?mode=ro", uri=True) if name == "user.db" else None
    obj.contacts.side_effect = lambda: {row[0]: row[1] for row in read(
        path, "SELECT id,name FROM user_table UNION ALL SELECT wxid,name FROM wechat_contactV1")}
    return obj


CFG = {"target": "all", "device_code": "pc", "cooldown": 0, "dry_run": False}


def read(path, sql, parameters=()):
    with sqlite3.connect(path) as con:
        return con.execute(sql, parameters).fetchall()


def add(store, contact_id, name=None, table="wechat_contactV1"):
    if name is None:
        name = f"New customer {contact_id}"
    with sqlite3.connect(store.data_dir / "user.db") as con:
        con.execute(f"INSERT OR REPLACE INTO {table} VALUES (?,?)", (contact_id, name))


def baseline(agent, store):
    add(store, "old", "Old customer")
    assert agent.scan_added_contacts(store, CFG) == 0
    assert agent.rlog.pending() == []


def location_messages(agent, store):
    path = store.data_dir / "message.db"
    with sqlite3.connect(path) as con:
        con.execute("""CREATE TABLE message_table (
            message_id INTEGER PRIMARY KEY, conversation_id TEXT, sender_id TEXT,
            send_time INTEGER, content_type INTEGER, content BLOB)""")
        con.execute("INSERT INTO message_table VALUES (10,'S:own_new','own',100,2,?)", (b"Recruiting",))
    user_connection = store._conn.side_effect
    store._conn.side_effect = lambda name: (
        sqlite3.connect(path) if name == "message.db" else user_connection(name))
    return path


CARD = {"lng": 113.3, "lat": 23.1, "name": "正门", "address": "园区正门"}
CID = "S:own_new"


def test_historical_card_can_match_same_coordinates_with_legacy_punctuation(agent):
    card = {**CARD, "address": "万宝北28号,36号", "name": "松下万宝(广州)-正门"}
    legacy = {**card, "address": "万宝北28号、36号", "name": "松下万宝广州-正门"}
    raw = location_body(agent, legacy)
    assert agent._matching_historical_location(raw, card)
    assert not agent._matching_location(raw, card)
    assert not agent._matching_historical_location(raw, {**card, "lng": card["lng"] + 0.001})
    assert not agent._matching_historical_location(raw, {**card, "name": "松下万宝广州-西门"})


def location_body(agent, card):
    address, name = card["address"].encode(), card["name"].encode()
    return (b"\x09" + struct.pack("<d", card["lng"]) + b"\x11" + struct.pack("<d", card["lat"])
            + b"\x1a" + agent.location_card._varint(len(address)) + address
            + b"\x22" + agent.location_card._varint(len(name)) + name + b"\x29" + b"\0" * 8)


@pytest.mark.parametrize("recipient,longitude,expected", [
    (CID, CARD["lng"], "sent"),
    ("S:own_other", CARD["lng"], "unknown"),
    (CID, 114, "unknown"),
])
def test_opening_card_requires_matching_new_outbound(agent, store, monkeypatch, recipient, longitude, expected):
    path = location_messages(agent, store)
    older = location_body(agent, CARD)
    with sqlite3.connect(path) as con:
        con.execute("INSERT INTO message_table VALUES (9,?,'own',100,6,?)", (CID, older))
    monkeypatch.setattr(agent, "_recipient_unchanged", lambda *_: True)

    def send_card(*args, **kwargs):
        with sqlite3.connect(path) as con:
            con.execute("INSERT INTO message_table VALUES (11,?,'own',101,6,?)",
                        (recipient, location_body(agent, {**CARD, "lng": longitude})))
        return True, "已回车"

    monkeypatch.setattr(agent.location_card, "send_card", send_card)
    before = agent._location_outbound(store, CID, f"{CID}:10")
    assert before == {}
    status, _, outbound = agent._send_opening_card(store, CID, CARD, before, f"{CID}:10", lambda: True, lambda: True)
    assert status == expected
    assert outbound == (f"{CID}:11" if expected == "sent" else "")


@pytest.mark.parametrize("deny_before_paste", [True, False])
def test_opening_card_renewal_denial_stops_enter_even_if_sender_catches(agent, store, monkeypatch, deny_before_paste):
    monkeypatch.setattr(agent, "_recipient_unchanged", lambda *_: True)
    tap = agent.win.tap

    def send_card(*args, **kwargs):
        try:
            agent.win.hotkey("ctrl", "v")
            agent.win.tap("enter")
        except agent._RecipientUnverified:
            return False, "sender caught denial"
        return True, "已回车"

    monkeypatch.setattr(agent.location_card, "send_card", send_card)
    status, _, outbound = agent._send_opening_card(
        store, CID, CARD, {}, f"{CID}:10", lambda: not deny_before_paste, lambda: False)
    assert (status, outbound) == ("deferred" if deny_before_paste else "unknown", "")
    tap.assert_not_called()


@pytest.mark.parametrize("landed", [False, True])
def test_opening_card_restart_reconciles_without_replay(agent, store, monkeypatch, landed):
    path = location_messages(agent, store)
    now = agent.time.time()
    version = "a" * 64
    baseline(agent, store)
    add(store, "new")
    assert agent.scan_added_contacts(store, CFG) == 1
    trigger_id = agent.rlog.pending()[0]["message_id"]
    assert agent.rlog.begin_reply_attempt(trigger_id, CID, "开场")
    assert agent.rlog.has_unconfirmed_opening(CID)
    agent.rlog.stage_opening_card(CID, 2, version, f"{CID}:10", now, trigger_id=trigger_id)
    assert agent.rlog.begin_opening_card(CID, 2, version)
    if landed:
        with sqlite3.connect(path) as con:
            con.execute("INSERT INTO message_table VALUES (11,?,'own',101,6,?)", (CID, location_body(agent, CARD)))
    agent.rlog = load_reply_store(agent.rlog.DB_PATH)
    agent.rlog.recover_interrupted_replies()
    assert not agent.rlog.has_unconfirmed_opening(CID)
    assert agent.rlog.opening_sent(CID)
    monkeypatch.setattr(agent, "find_data_dir", lambda: store.data_dir)
    monkeypatch.setattr(agent.time, "time", lambda: now + 120)
    agent._brain.opening.return_value = {"ok": True, "version": version,
                                        "items": [{"seq": 2, "kind": "location", "location": CARD}]}
    send = MagicMock()
    monkeypatch.setattr(agent.location_card, "send_card", send)
    agent._resume_opening_cards(store, CFG, "own")
    send.assert_not_called()
    assert read(agent.rlog.DB_PATH, "SELECT state,message_id FROM opening_cards") == (
        [("sent", f"{CID}:11")] if landed else [("unknown", "")])


def test_opening_card_is_held_when_opening_is_disabled(agent, store):
    agent.rlog.stage_opening_card(CID, 2, "a" * 64, f"{CID}:10", agent.time.time())
    agent._brain.opening.return_value = {"ok": False, "version": "b" * 64, "items": []}
    agent._resume_opening_cards(store, CFG, "own")
    assert read(agent.rlog.DB_PATH, "SELECT state FROM opening_cards") == [("held",)]
    agent._brain.opening_card_permission.assert_not_called()


@pytest.mark.parametrize("outbound,expected", [
    ([(11, CID)], ("sent", f"{CID}:11", 0)),
    ([(11, CID), (12, CID)], ("ready", "", 0)),
    ([(11, "S:own_other")], ("ready", "", 0)),
    ([(9, CID)], ("ready", "", 0)),
])
def test_ready_opening_card_reconciles_anchored_outbound_without_search(
        agent, store, monkeypatch, outbound, expected):
    path = location_messages(agent, store)
    with sqlite3.connect(path) as con:
        con.executemany("INSERT INTO message_table VALUES (?,?,'own',100,6,?)",
                        [(mid, cid, location_body(agent, CARD)) for mid, cid in outbound])
    add(store, "new", "。")
    version = "a" * 64
    agent.rlog.stage_opening_card(CID, 2, version, f"{CID}:10", agent.time.time())
    agent._brain.opening.return_value = {"ok": True, "version": version,
                                        "items": [{"seq": 2, "kind": "location", "location": CARD}]}
    monkeypatch.setattr(agent, "find_data_dir", lambda: store.data_dir)
    search = MagicMock(return_value=None)
    open_chat = MagicMock()
    monkeypatch.setattr(agent, "_recipient_search_term", search)
    monkeypatch.setattr(agent, "_send_text", open_chat)

    agent._resume_opening_cards(store, CFG, "own")

    assert read(agent.rlog.DB_PATH, "SELECT state,message_id,attempts FROM opening_cards") == [expected]
    open_chat.assert_not_called()
    agent._brain.opening_card_permission.assert_not_called()
    if expected[0] == "sent":
        search.assert_not_called()
        agent._brain.log_receipt.assert_called_once_with(CID, 2, "location", "sent", "")
    else:
        agent._brain.log_receipt.assert_not_called()


def test_held_picker_search_does_not_take_the_opening_card_turn(agent, store, monkeypatch):
    other = "S:own_other"
    add(store, "new", "First Customer")
    add(store, "other", "Second Customer")
    now = agent.time.time()
    version = "a" * 64
    agent.rlog.stage_opening_card(CID, 2, version, f"{CID}:10", now - 2)
    agent.rlog.stage_opening_card(other, 2, version, f"{other}:20", now - 1)
    agent.rlog.hold_picker_search("own", CID, agent._picker_search_digest("First Customer"))
    agent._brain.opening.return_value = {"ok": True, "version": version,
                                        "items": [{"seq": 2, "kind": "location", "location": CARD}]}
    agent._brain.opening_card_permission.return_value = "allow"
    monkeypatch.setattr(agent, "find_data_dir", lambda: store.data_dir)
    monkeypatch.setattr(agent, "_recipient_search_term", lambda store, peer, term, **kw: term)
    monkeypatch.setattr(agent, "_location_outbound", lambda *_: {})
    attempt = MagicMock()
    monkeypatch.setattr(agent, "_attempt_opening_card", attempt)
    open_chat = MagicMock(side_effect=lambda store, term, cid, body, **kw:
                          ("blocked", "held", "") if cid == CID else ("ready", "", ""))
    monkeypatch.setattr(agent, "_send_text", open_chat)

    agent._resume_opening_cards(store, CFG, "own")

    assert [call.args[2] for call in open_chat.call_args_list] == [other]
    assert attempt.call_args.args[1] == other
    assert read(agent.rlog.DB_PATH, "SELECT attempts FROM opening_cards WHERE conv_id=?", (CID,)) == [(0,)]


def test_opening_card_does_not_bypass_an_earlier_failed_media(agent, store, monkeypatch):
    baseline(agent, store)
    add(store, "new")
    assert agent.scan_added_contacts(store, CFG) == 1
    agent._brain.opening.return_value = {"ok": True, "version": "a" * 64, "items": [
        {"seq": 1, "kind": "text", "content": "Recruiting", "delay_ms": 0},
        {"seq": 2, "kind": "video", "media_name": "intro.mp4", "delay_ms": 0},
        {"seq": 3, "kind": "location", "location": CARD, "delay_ms": 0},
    ]}
    monkeypatch.setattr(agent, "_send_agent_media", lambda *args, **kwargs: ("unknown", "未确认"))
    agent.drain(store, CFG)
    assert read(agent.rlog.DB_PATH, "SELECT state FROM opening_cards") == []
    agent._brain.opening_card_permission.assert_not_called()


@pytest.mark.parametrize("may_have_sent", [False, True])
def test_opening_card_is_recovered_without_replaying_recruitment_text(agent, store, monkeypatch, may_have_sent):
    baseline(agent, store)
    add(store, "new", "New customer")
    assert agent.scan_added_contacts(store, CFG) == 1
    card = CARD
    monkeypatch.setattr(agent, "find_data_dir", lambda: store.data_dir)
    agent._brain.opening_card_permission.return_value = "allow"
    agent._brain.opening.return_value = {"ok": True, "position_id": 33, "version": "a" * 64, "items": [
        {"seq": 1, "kind": "text", "content": "Recruiting", "delay_ms": 0},
        {"seq": 2, "kind": "location", "location": card, "delay_ms": 0},
    ]}
    monkeypatch.setattr(agent, "_location_outbound", lambda *_: {})
    send_card = MagicMock(side_effect=[("unknown" if may_have_sent else "blocked", "失败", ""),
                                       ("sent", "已回读", "S:own_new:123")])
    monkeypatch.setattr(agent, "_send_opening_card", send_card)
    def reopen(store, name, cid, body, **kwargs):
        if kwargs.get("open_only"):
            agent._recipient_proof = (cid, (1, b"heading"))
            return "ready", "", ""
        return "sent", "", f"{cid}:text-id"
    send_text = MagicMock(side_effect=reopen)
    monkeypatch.setattr(agent, "_send_text", send_text)
    agent.drain(store, CFG)
    assert send_card.call_count == 1
    agent.rlog = load_reply_store(agent.rlog.DB_PATH)
    now = agent.time.time()
    monkeypatch.setattr(agent.time, "time", lambda: now + 120)
    agent.drain(store, CFG)
    agent.drain(store, CFG)
    assert send_card.call_count == (1 if may_have_sent else 2)
    assert [call.args[3] for call in send_text.call_args_list if not call.kwargs.get("open_only")] == ["Recruiting"]
    if not may_have_sent:
        agent._brain.log_receipt.assert_any_call("S:own_new", 2, "location", "sent", "")
    assert read(agent.rlog.DB_PATH, "SELECT state,message_id FROM opening_cards") == (
        [("unknown", "")] if may_have_sent else [("sent", "S:own_new:123")])


def test_old_contacts_seed_only_and_new_contact_without_message_sends_saved_order(agent, store):
    baseline(agent, store)
    add(store, "new")
    assert agent.scan_added_contacts(store, CFG) == 1
    queued = agent.rlog.pending()
    assert len(queued) == 1 and queued[0]["in_text"] == "" and queued[0]["in_type"] == 1011
    agent.drain(store, CFG)
    assert [call.args[2] for call in agent.core_send.send.call_args_list] == ["Custom first", "Custom second"]
    assert agent.time.sleep.call_args_list[-2:] == [((3.5,),), ((2.0,),)]
    agent._brain.chat.assert_not_called()
    assert agent.scan_added_contacts(store, CFG) == 0


@pytest.mark.parametrize(("picker_still_open", "blocked_part"), [(False, 1), (True, 1), (False, 2)])
def test_unverified_opening_only_holds_its_contact(agent, store, monkeypatch, picker_still_open, blocked_part):
    baseline(agent, store)
    add(store, "first", "😔 梦醒时分 °")
    assert agent.scan_added_contacts(store, CFG) == 1
    add(store, "second", "普通联系人")
    assert agent.scan_added_contacts(store, CFG) == 1
    send = agent._send_text
    picker = False

    def attempt(store, name, cid, body, **kwargs):
        nonlocal picker
        if cid == "S:own_first" and kwargs["part"] == blocked_part:
            picker = picker_still_open
            return "blocked", agent._RECIPIENT_BLOCKED, ""
        return send(store, name, cid, body, **kwargs)

    monkeypatch.setattr(agent, "_send_text", attempt)
    agent.desktop_send_ready.side_effect = lambda _route: (not picker, "")
    agent.drain(store, CFG)
    first = read(agent.rlog.DB_PATH, "SELECT status,last_step FROM reply_log WHERE conv_id=? AND message_id NOT LIKE 'opening:%'", ("S:own_first",))
    assert first == ([('held', 'held')] if blocked_part == 1 else [('unknown', 'partial')])
    if blocked_part == 2:
        agent._brain.log_receipt.assert_any_call("S:own_first", 1, "text", "sent")
    if picker_still_open:
        assert [row["conv_id"] for row in agent.rlog.pending()] == ["S:own_second"]
        agent.core_send.send.assert_not_called()
        picker = False
        agent.drain(store, CFG)
    agent.drain(store, CFG)
    sent_to = ["S:own_first"] if blocked_part == 2 else []
    assert [call.kwargs["expect_id"] for call in agent.core_send.send.call_args_list] == sent_to + ["S:own_second"] * 2
    agent._brain.chat.assert_not_called()


def test_new_contact_can_start_enabled_flow_without_customer_text(agent, store):
    baseline(agent, store)
    agent._brain.flow.return_value = {"position_id": 1, "version": 3, "status": "enabled", "entry_key": "intro",
        "nodes": [{"node_key": "intro", "node_type": "text", "parts": [{"kind": "text", "body": "Flow intro", "delay_ms": 0}],
                   "await_reply": True, "wait_minutes": 10}], "edges": []}
    add(store, "new")
    assert agent.scan_added_contacts(store, CFG) == 1
    agent.drain(store, CFG)
    assert agent.core_send.send.call_args.args[2] == "Flow intro"
    assert agent._flow_state.get("S:own_new")["phase"] == "awaiting"
    agent._brain.chat.assert_not_called()
    agent._brain.opening.assert_not_called()


def test_empty_successful_baseline_then_first_new_contact(agent, store):
    assert agent.scan_added_contacts(store, CFG) == 0
    add(store, "new")
    assert agent.scan_added_contacts(store, CFG) == 1


def test_reopening_ledger_preserves_baseline_and_exactly_one_pending_trigger(agent, store):
    baseline(agent, store)
    add(store, "new")
    assert agent.scan_added_contacts(store, CFG) == 1
    agent.rlog = load_reply_store(agent.rlog.DB_PATH)
    assert agent.scan_added_contacts(store, CFG) == 0
    assert len(agent.rlog.pending()) == 1


def test_rename_delete_and_reappearance_do_not_welcome_old_contact(agent, store):
    baseline(agent, store)
    add(store, "old", "Changed name")
    assert agent.scan_added_contacts(store, CFG) == 0
    with sqlite3.connect(store.data_dir / "user.db") as con:
        con.execute("DELETE FROM wechat_contactV1")
    assert agent.scan_added_contacts(store, CFG) == 0
    add(store, "old")
    assert agent.scan_added_contacts(store, CFG) == 0


def test_name_missing_at_addition_survives_restart_and_uses_original_event_time(agent, store, monkeypatch):
    baseline(agent, store)
    monkeypatch.setattr(agent.time, "time", lambda: 1234)
    add(store, "new", "")
    assert agent.scan_added_contacts(store, CFG) == 0
    agent.rlog = load_reply_store(agent.rlog.DB_PATH)
    monkeypatch.setattr(agent.time, "time", lambda: 5678)
    add(store, "new", "Named later")
    assert agent.scan_added_contacts(store, CFG) == 1
    assert agent.rlog.pending()[0]["msg_time"] == 1234


def test_internal_employee_and_self_never_become_welcome_candidates(agent, store):
    baseline(agent, store)
    add(store, "coworker", "Employee", table="user_table")
    add(store, "own", "Our account")
    assert agent.scan_added_contacts(store, CFG) == 0
    assert agent.rlog.pending() == []


@pytest.mark.parametrize("failure", ["missing", "schema", "exception"])
def test_unreadable_initial_snapshot_does_not_create_false_baseline(agent, store, failure):
    original = store._conn.side_effect
    if failure == "missing":
        store._conn.side_effect = lambda _: None
    elif failure == "schema":
        store._conn.side_effect = lambda _: sqlite3.connect(":memory:")
    else:
        store._conn.side_effect = sqlite3.OperationalError("unreadable")
    assert agent.scan_added_contacts(store, CFG) == 0
    assert read(agent.rlog.DB_PATH, "SELECT COUNT(*) FROM contact_baselines") == [(0,)]
    store._conn.side_effect = original
    add(store, "old")
    assert agent.scan_added_contacts(store, CFG) == 0
    add(store, "new")
    assert agent.scan_added_contacts(store, CFG) == 1


def test_failed_read_after_baseline_retries_new_contact_when_read_recovers(agent, store):
    baseline(agent, store)
    original = store._conn.side_effect
    add(store, "new")
    store._conn.side_effect = lambda _: None
    assert agent.scan_added_contacts(store, CFG) == 0
    store._conn.side_effect = original
    assert agent.scan_added_contacts(store, CFG) == 1


def test_missing_account_source_never_uses_leftover_decrypted_contact_cache(agent, store):
    add(store, "cached-old")
    cached = sqlite3.connect(":memory:")
    cached.executescript("CREATE TABLE wechat_contactV1(wxid,name);"
                         "INSERT INTO wechat_contactV1 VALUES ('cached-old','Old');")
    store.data_dir = store.data_dir / "missing-profile"
    store._conn.side_effect = lambda _: cached
    try:
        assert agent.scan_added_contacts(store, CFG) == 0
        store._conn.assert_not_called()
        assert read(agent.rlog.DB_PATH, "SELECT COUNT(*) FROM contact_baselines") == [(0,)]
    finally:
        cached.close()


def test_new_accounts_and_different_data_directories_have_separate_baselines(agent, store, tmp_path):
    baseline(agent, store)
    store.self_id.return_value = "other-account"
    add(store, "existing-on-other-account")
    assert agent.scan_added_contacts(store, CFG) == 0
    add(store, "new-on-other-account")
    assert agent.scan_added_contacts(store, CFG) == 1
    store.data_dir = tmp_path / "different-profile"
    store.data_dir.mkdir()
    with sqlite3.connect(store.data_dir / "user.db") as con:
        con.execute("CREATE TABLE wechat_contactV1(wxid,name)")
        con.execute("INSERT INTO wechat_contactV1 VALUES ('other-existing','Known')")
    path = store.data_dir / "user.db"
    store._conn.side_effect = lambda _: sqlite3.connect(path)
    assert agent.scan_added_contacts(store, CFG) == 0
    assert read(agent.rlog.DB_PATH, "SELECT COUNT(*) FROM contact_baselines") == [(3,)]


def test_real_reverse_order_session_id_is_reused(agent, store):
    baseline(agent, store)
    add(store, "new")
    store.sessions.return_value = [{"id": "S:new_own"}]
    assert agent.scan_added_contacts(store, CFG) == 1
    assert agent.rlog.pending()[0]["conv_id"] == "S:new_own"


@pytest.mark.parametrize("seen_id", ["S:own_new", "S:new_own"])
def test_previously_welcomed_contact_not_sent_again_with_other_member_order(agent, store, seen_id):
    baseline(agent, store)
    add(store, "new")
    agent._save_greeted({seen_id})
    assert agent.scan_added_contacts(store, CFG) == 0


def test_transaction_failure_does_not_consume_observation_or_leave_partial_trigger(agent, store):
    baseline(agent, store)
    add(store, "new")
    with sqlite3.connect(agent.rlog.DB_PATH) as con:
        con.execute("CREATE TRIGGER reject_contact_trigger BEFORE INSERT ON reply_log "
                    "BEGIN SELECT RAISE(ABORT,'simulated disk failure'); END")
    with pytest.raises(sqlite3.IntegrityError):
        agent.scan_added_contacts(store, CFG)
    assert read(agent.rlog.DB_PATH, "SELECT welcome_pending FROM observed_contacts WHERE contact_id='new'") == [(1,)]
    assert agent.rlog.pending() == []
    with sqlite3.connect(agent.rlog.DB_PATH) as con:
        con.execute("DROP TRIGGER reject_contact_trigger")
    assert agent.scan_added_contacts(store, CFG) == 1
    assert agent.scan_added_contacts(store, CFG) == 0


def test_initial_baseline_transaction_failure_rolls_back_all_contacts(agent, store):
    add(store, "old")
    with sqlite3.connect(agent.rlog.DB_PATH) as con:
        con.execute("CREATE TRIGGER reject_baseline BEFORE INSERT ON contact_baselines "
                    "BEGIN SELECT RAISE(ABORT,'simulated disk failure'); END")
    with pytest.raises(sqlite3.IntegrityError):
        agent.scan_added_contacts(store, CFG)
    assert read(agent.rlog.DB_PATH, "SELECT COUNT(*) FROM observed_contacts") == [(0,)]


def test_explicit_target_keeps_legacy_behavior_and_broadening_has_no_backlog(agent, store):
    add(store, "selected", "Selected")
    cfg = {**CFG, "target": "Selected"}
    assert agent.scan_added_contacts(store, cfg) == 1
    add(store, "outside", "Outside")
    assert agent.scan_added_contacts(store, cfg) == 0
    assert agent.scan_added_contacts(store, CFG) == 0
    assert len(agent.rlog.pending()) == 1


def test_explicit_reverse_session_target_keeps_unnamed_addition_pending(agent, store):
    baseline(agent, store)
    cfg = {**CFG, "target": "S:new_own"}
    store.sessions.return_value = [{"id": "S:new_own"}]
    add(store, "new", "")
    assert agent.scan_added_contacts(store, cfg) == 0
    add(store, "new", "Named later")
    assert agent.scan_added_contacts(store, cfg) == 1
    assert agent.rlog.pending()[0]["conv_id"] == "S:new_own"


def test_dify_does_not_queue_agent_opening_or_replay_contacts_after_switch(agent, store):
    baseline(agent, store)
    agent._brain.reply_provider = "dify"
    add(store, "dify-contact")
    assert agent.scan_added_contacts(store, CFG) == 0
    agent._brain.reply_provider = "agent"
    assert agent.scan_added_contacts(store, CFG) == 0
    assert agent.rlog.pending() == []


@pytest.mark.parametrize("provider", ["agent", "dify"])
def test_startup_waits_for_acknowledged_provider_before_resolving_new_contact(agent, store, provider):
    baseline(agent, store)
    agent._brain.reply_provider = ""
    add(store, "new-before-mode-sync")
    assert agent.scan_added_contacts(store, CFG) == 0
    assert agent.rlog.pending() == []
    agent._brain.reply_provider = provider
    assert agent.scan_added_contacts(store, CFG) == int(provider == "agent")
    agent._brain.reply_provider = "agent"
    assert agent.scan_added_contacts(store, CFG) == 0


@pytest.mark.parametrize("control", ["takeover", "abandoned", "offline", "window"])
def test_contact_welcome_obeys_existing_send_controls(agent, store, monkeypatch, control):
    baseline(agent, store)
    add(store, "new")
    assert agent.scan_added_contacts(store, CFG) == 1
    if control in ("takeover", "abandoned"):
        monkeypatch.setattr(agent.remote_cfg, control + "_sessions", lambda: {"S:own_new"})
    elif control == "window":
        agent.desktop_send_ready.return_value = (False, "not ready")
    agent.drain(store, CFG, wecom_state="offline" if control == "offline" else "online")
    agent.core_send.send.assert_not_called()


@pytest.mark.parametrize("name", ["user.db", "user.db-wal"])
def test_contact_database_only_change_updates_watched_signature(agent, tmp_path, name):
    previous = agent.wal_signature(tmp_path)
    (tmp_path / name).write_bytes(b"contact-only change")
    assert agent.wal_signature(tmp_path) != previous


def test_partial_database_refresh_is_not_accepted_and_can_be_retried(agent, store):
    store.refresh.side_effect = [{"decrypted": 3, "failed": 1}, {"decrypted": 4, "failed": 0}]
    with pytest.raises(RuntimeError, match="刷新未完成"):
        agent.refresh_store(store)
    agent.refresh_store(store)
    assert store.refresh.call_count == 2


def test_unknown_account_never_creates_baseline_or_contact_trigger(agent, store):
    store.self_id.return_value = "unknown"
    add(store, "old")
    assert agent.scan_added_contacts(store, CFG) == 0
    assert read(agent.rlog.DB_PATH, "SELECT COUNT(*) FROM contact_baselines") == [(0,)]


def test_duplicate_search_names_wait_until_the_new_contact_is_unique(agent, store):
    baseline(agent, store)
    add(store, "new", "Old customer")
    assert agent.scan_added_contacts(store, CFG) == 0
    assert agent.rlog.pending() == []
    add(store, "new", "Unique name")
    assert agent.scan_added_contacts(store, CFG) == 1


@pytest.mark.parametrize("kind", ["image", "video"])
def test_media_first_opening_never_pastes_into_an_unselected_chat(agent, store, kind):
    baseline(agent, store)
    agent._brain.opening.return_value = {"ok": True, "items": [
        {"seq": 1, "kind": kind, "media_name": "asset", "delay_ms": 0},
        {"seq": 2, "kind": "text", "content": "Later", "delay_ms": 0},
    ]}
    agent.media_fetch.ensure_media = MagicMock(return_value=(True, "ready"))
    add(store, "new")
    agent.scan_added_contacts(store, CFG)
    agent.drain(store, CFG)
    agent.core_send.paste_media.assert_not_called()
    agent.core_send.send.assert_not_called()
    assert "S:own_new" not in agent._load_greeted()


@pytest.mark.parametrize("failure", ["prefetch", "send"])
def test_failed_opening_media_stops_later_items_without_locking_a_verified_contact(agent, store, failure):
    baseline(agent, store)
    agent._brain.opening.return_value = {"ok": True, "items": [
        {"seq": 1, "kind": "text", "content": "First", "delay_ms": 0},
        {"seq": 2, "kind": "image", "media_name": "asset", "delay_ms": 0},
        {"seq": 3, "kind": "text", "content": "Must not send", "delay_ms": 0},
    ]}
    agent.media_fetch.ensure_media = MagicMock(return_value=(failure != "prefetch", "prefetch result"))
    agent.core_send.paste_media.return_value = (False, "uncertain")
    add(store, "new")
    agent.scan_added_contacts(store, CFG)
    agent.drain(store, CFG)
    assert agent.core_send.send.call_count == 1
    assert "S:own_new" in agent._load_greeted()
    assert not agent.rlog.has_unconfirmed_opening("S:own_new")
    agent.drain(store, CFG)
    assert agent.core_send.send.call_count == 1


@pytest.mark.parametrize("control", ["takeover", "abandoned", "mode"])
@pytest.mark.parametrize("flow", [False, True])
def test_control_change_during_gap_stops_remaining_introduction(agent, store, monkeypatch, control, flow):
    baseline(agent, store)
    if flow:
        agent._brain.flow.return_value = {"position_id": 1, "version": 1, "status": "enabled", "entry_key": "intro",
            "nodes": [{"node_key": "intro", "node_type": "text", "parts": [
                {"kind": "text", "body": "First", "delay_ms": 0},
                {"kind": "text", "body": "Must not send", "delay_ms": 0}], "await_reply": True}], "edges": []}
    def change_control(_seconds):
        if control == "mode":
            agent._brain.reply_provider = "dify"
        else:
            monkeypatch.setattr(agent.remote_cfg, control + "_sessions", lambda: {"S:own_new"})
    monkeypatch.setattr(agent.time, "sleep", change_control)
    add(store, "new")
    agent.scan_added_contacts(store, CFG)
    agent.drain(store, CFG)
    assert agent.core_send.send.call_count == 1
    if flow:
        assert agent._flow_state.get("S:own_new")["phase"] == "held"
    else:
        assert "S:own_new" not in agent._load_greeted()


def test_mode_transition_preserves_contact_until_the_effective_source_is_ready(agent, store):
    baseline(agent, store)
    agent._brain.reply_provider = "dify"
    agent._brain.reply_mode_status = {"phase": "applying"}
    add(store, "new")
    assert agent.scan_added_contacts(store, CFG) == 0
    agent._brain.reply_mode_status = {"phase": "completed"}
    agent._brain.reply_provider = "agent"
    assert agent.scan_added_contacts(store, CFG) == 1


@pytest.mark.parametrize("kind", ["image", "video"])
@pytest.mark.parametrize("delivery", ["confirmed", "missing", "other-chat", "ambiguous", "refresh-failed"])
def test_agent_media_requires_unique_new_target_message_after_refresh(agent, store, kind, delivery, monkeypatch):
    # 2026-11-25 起回读会重试（视频要等企微转码写库），测试里把等待抹掉
    monkeypatch.setattr(agent.time, "sleep", lambda _s: None)
    # 本版企微的真实落库类型：图片 14、视频 23（43/49/3/13 是旧版本）
    ctype = 14 if kind == "image" else 23
    path = store.data_dir / "message.db"
    with sqlite3.connect(path) as con:
        con.execute("CREATE TABLE message_table(message_id INTEGER,conversation_id TEXT,sender_id TEXT,content_type INTEGER,send_time INTEGER)")
        con.execute("INSERT INTO message_table VALUES(1,'S:own_new','own',?,100)", (ctype,))
    original = store._conn.side_effect
    store._conn.side_effect = lambda name: sqlite3.connect(path) if name == "message.db" else original(name)
    def paste(*args, **kwargs):
        if delivery not in ("missing", "refresh-failed"):
            with sqlite3.connect(path) as con:
                con.execute("INSERT INTO message_table VALUES(2,?,'own',?,200)",
                    ("S:own_other" if delivery == "other-chat" else "S:own_new", ctype))
                if delivery == "ambiguous":
                    con.execute("INSERT INTO message_table VALUES(3,'S:own_new','own',?,200)", (ctype,))
        return True, "Enter pressed"
    agent.core_send.paste_media.side_effect = paste
    if delivery == "refresh-failed":
        store.refresh.return_value = {"failed": 1}
    status, _ = agent._send_agent_media(store, "S:own_new", "asset", kind, MagicMock(), route="opening")
    assert status == ("sent" if delivery == "confirmed" else "unknown")
    # 确认成功刷一次就够；失败会重试到上限
    assert store.refresh.call_count == (1 if delivery == "confirmed" else 4)
    agent.core_send.paste_media.assert_called_once()


def test_unreadable_media_snapshot_prevents_any_media_input(agent, store):
    status, _ = agent._send_agent_media(store, "S:own_new", "asset", "image", MagicMock(), route="opening")
    assert status == "failed"
    agent.core_send.paste_media.assert_not_called()


@pytest.mark.parametrize("change", ["duplicate", "rename"])
def test_search_identity_is_checked_again_after_contact_trigger_is_queued(agent, store, change):
    baseline(agent, store)
    add(store, "new", "Original name")
    assert agent.scan_added_contacts(store, CFG) == 1
    add(store, "old" if change == "duplicate" else "new", "Original name" if change == "duplicate" else "Changed name")
    agent.drain(store, CFG)
    if change == "duplicate":
        # 同名撞车仍然拦：搜索框分不清两个人，宁可停下等人工
        agent.core_send.send.assert_not_called()
        assert "S:own_new" not in agent._load_greeted()
    else:
        # 客户改昵称不再拦（2026-11-25）：会话 ID 没变，靠发后回读校验落点
        agent.core_send.send.assert_called()


def test_external_contact_sharing_employee_name_is_not_searched_ambiguously(agent, store):
    baseline(agent, store)
    add(store, "employee", "Same name", table="user_table")
    add(store, "new", "Same name")
    assert agent.scan_added_contacts(store, CFG) == 0
    assert agent.rlog.pending() == []


def test_two_contact_scanners_commit_only_one_welcome_trigger(agent, store):
    from concurrent.futures import ThreadPoolExecutor
    baseline(agent, store)
    add(store, "new")
    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(lambda _: agent.scan_added_contacts(store, CFG), range(2)))
    assert sorted(results) == [0, 1]
    assert len(agent.rlog.pending()) == 1


@pytest.mark.parametrize("failure", ["wrong-chat", "missing-id", "exception", "second-part"])
def test_contact_opening_uncertainty_survives_restart_and_new_inbound_without_replay(agent, store, failure):
    baseline(agent, store)
    add(store, "new")
    agent.scan_added_contacts(store, CFG)
    confirmed = {"ok": True, "conversation_id": "S:own_new"}
    if failure == "exception":
        agent.core_send.send.side_effect = RuntimeError("after Enter")
    elif failure == "second-part":
        agent.core_send.send.side_effect = [confirmed, {"ok": False, "detail": "interrupted"}]
    else:
        agent.core_send.send.side_effect = None
        agent.core_send.send.return_value = {"ok": True, "conversation_id": "S:own_other" if failure == "wrong-chat" else ""}
    agent.drain(store, CFG)
    assert agent.rlog.has_unconfirmed_opening("S:own_new")
    expected = 2 if failure == "second-part" else 1
    agent.rlog = load_reply_store(agent.rlog.DB_PATH)
    assert agent.scan_added_contacts(store, CFG) == 0
    agent.rlog.record_incoming({"id": "later", "conv_id": "S:own_new", "conv_name": "New customer new",
                               "text": "New question", "type": 2, "time": 123456})
    agent.drain(store, CFG)
    assert agent.core_send.send.call_count == expected
    assert "S:own_new" not in agent._load_greeted()


@pytest.mark.parametrize("card_already_sent", [False, True])
def test_existing_opening_only_restores_missing_card_and_answers_question(agent, store, monkeypatch, card_already_sent):
    add(store, "new", "New customer")
    path = location_messages(agent, store)
    now = int(agent.time.time())
    with sqlite3.connect(path) as con:
        con.execute("UPDATE message_table SET send_time=?,content='Recruiting' WHERE message_id=10", (now - 120,))
        if card_already_sent:
            con.execute("INSERT INTO message_table VALUES (11,?,?,?,6,?)",
                        (CID, "own", now - 119, location_body(agent, CARD)))
    # Run the actual history decoder against the local SQLite rows.
    monkeypatch.setattr(agent, "find_data_dir", lambda: store.data_dir)
    agent._brain.opening.return_value = {"ok": True, "position_id": 33, "version": "a" * 64, "items": [
        {"seq": 1, "kind": "text", "content": "Recruiting", "delay_ms": 0},
        {"seq": 2, "kind": "location", "location": CARD, "delay_ms": 0},
    ]}
    agent._brain.chat.return_value = {"ok": True, "reply": "You can interview tomorrow."}
    agent.rlog.record_incoming({"id": "12", "conv_id": CID, "conv_name": "New customer",
                               "text": "Can I interview today?", "type": 2, "time": now - 10})

    agent.drain(store, CFG)

    assert [call.args[2] for call in agent.core_send.send.call_args_list] == ["You can interview tomorrow."]
    assert read(agent.rlog.DB_PATH, "SELECT state,message_id FROM opening_cards") == (
        [("sent", f"{CID}:11")] if card_already_sent else [("ready", "")])


def test_confirmed_unknown_opening_restores_held_question(agent, store, monkeypatch):
    path = location_messages(agent, store)
    now = int(agent.time.time())
    with sqlite3.connect(path) as con:
        con.execute("UPDATE message_table SET send_time=?,content='Recruiting' WHERE message_id=10", (now - 30,))
    monkeypatch.setattr(agent, "find_data_dir", lambda: store.data_dir)
    agent._brain.opening.return_value = {"ok": True, "position_id": 33, "version": "a" * 64, "items": [
        {"seq": 1, "kind": "text", "content": "Recruiting", "delay_ms": 0},
    ]}
    agent._brain.chat.return_value = {"ok": True, "reply": "Shift answer"}
    add(store, "new", "Customer")
    monkeypatch.setattr(agent, "_recipient_heading", lambda: None)
    agent.rlog.queue_context("own", "active")
    agent.rlog.record_incoming({"id": "9", "conv_id": CID, "conv_name": "Customer",
                               "text": "Hello", "type": 2, "time": now - 40})
    agent.rlog.mark_unknown("9", CID, "已执行发送，企微库未确认目标会话，请核对实际落点", "开场", "Recruiting")
    with sqlite3.connect(agent.rlog.DB_PATH) as con:
        con.execute("UPDATE reply_log SET replied_at=? WHERE message_id='9'", (now - 29,))
    agent.rlog.record_incoming({"id": "11", "conv_id": CID, "conv_name": "Customer",
                               "text": "Is this a day shift?", "type": 2, "time": now - 10})
    agent.rlog.mark_held("11", CID, "该会话开场结果待人工核对")

    agent.drain(store, CFG)

    assert read(agent.rlog.DB_PATH, "SELECT message_id,status FROM reply_log WHERE message_id NOT LIKE 'opening:%' ORDER BY id"
                ) == [("9", "sent"), ("11", "sent")]
    assert [call.args[2] for call in agent.core_send.send.call_args_list] == ["Shift answer"]



@pytest.mark.parametrize("case,expected", [
    ("unrelated_outbound", "held"), ("existing_card", "sent"), ("duplicate_cards", "held"),
    ("card_other_chat", "held"),
    ("missing_anchor", None), ("other_sender_anchor", None), ("before_anchor", None),
    ("same_template_other_chat", None), ("same_template_twice", None), ("explicit_wrong_chat", None),
])
def test_ambiguous_opening_attempt_reconciles_only_anchored_same_chat(agent, store, monkeypatch, case, expected):
    send_card = MagicMock()
    monkeypatch.setattr(agent.location_card, "send_card", send_card)
    path = location_messages(agent, store)
    now = int(agent.time.time())
    with sqlite3.connect(path) as con:
        con.execute("UPDATE message_table SET send_time=?,content='Recruiting' WHERE message_id=10",
                    (now - 15 if case == "before_anchor" else now - 8,))
        if case != "missing_anchor":
            con.execute("INSERT INTO message_table VALUES (9,?,?,?,2,'Can I work here?')",
                        (CID, "other" if case == "other_sender_anchor" else "new", now - 14))
        con.execute("INSERT INTO message_table VALUES (11,?,?,?,2,?)",
                    (CID if case == "same_template_twice" else "S:own_other", "own", now - 7,
                     "Recruiting" if case in {"same_template_other_chat", "same_template_twice"} else "Unrelated"))
        for mid in (12, 13) if case == "duplicate_cards" else (12,) if case in {"existing_card", "card_other_chat"} else ():
            con.execute("INSERT INTO message_table VALUES (?, ?, 'own', ?, 6, ?)",
                        (mid, "S:own_other" if case == "card_other_chat" else CID, now - 6, location_body(agent, CARD)))
    monkeypatch.setattr(agent, "find_data_dir", lambda: store.data_dir)
    agent._brain.opening.return_value = {"ok": True, "version": "a" * 64, "items": [
        {"seq": 1, "kind": "text", "content": "Recruiting", "delay_ms": 0},
        {"seq": 2, "kind": "location", "location": CARD, "delay_ms": 0},
    ]}
    agent.rlog.record_incoming({"id": "9", "conv_id": CID, "conv_name": "Customer",
                               "text": "Can I work here?", "type": 2, "time": now - 14})
    reason = ("回读发现消息落到其他会话，请核对实际落点" if case == "explicit_wrong_chat" else
              "同一发送时段有多条新增出站，需核对实际落点")
    agent.rlog.mark_unknown("9", CID, f"开场第 1 项未完成，已有 0 项执行成功：{reason}", "开场", "Recruiting")
    with sqlite3.connect(agent.rlog.DB_PATH) as con:
        con.execute("UPDATE reply_log SET replied_at=? WHERE message_id='9'", (now - 6,))
    agent.rlog.record_incoming({"id": "14", "conv_id": CID, "conv_name": "Customer",
                               "text": "Is this a day shift?", "type": 2, "time": now - 3})
    agent.rlog.mark_held("14", CID, "该会话开场结果待人工核对")

    agent._reconcile_unconfirmed_openings(store, CFG, "own", set())

    assert read(agent.rlog.DB_PATH, "SELECT status FROM reply_log WHERE message_id='9'") == [
        ("sent" if expected else "unknown",)]
    assert read(agent.rlog.DB_PATH, "SELECT status FROM reply_log WHERE message_id='14'") == [("held",)]
    assert read(agent.rlog.DB_PATH, "SELECT state,text_id,message_id FROM opening_cards") == (
        [(expected, f"{CID}:10", f"{CID}:12" if expected == "sent" else "")] if expected else [])
    assert not agent.rlog.pending_opening_cards(now + 60)
    card_receipts = [call for call in agent._brain.log_receipt.call_args_list if call.args[2] == "location"]
    assert len(card_receipts) == (1 if expected == "sent" else 0)
    agent.core_send.send.assert_not_called()
    send_card.assert_not_called()


@pytest.mark.parametrize("ledger_case", ["empty", "different-account", "outside-window", "already-tracked"])
def test_historical_opening_scan_does_not_fetch_config_without_local_candidate(agent, store, monkeypatch, ledger_case):
    monkeypatch.setattr(agent, "find_data_dir", lambda: store.data_dir)
    now = int(agent.time.time())
    if ledger_case != "empty":
        cid = "S:other_new" if ledger_case == "different-account" else CID
        agent.rlog.record_opening_evidence(cid, f"{cid}:10", "9", 1, "Recruiting", [])
        if ledger_case == "outside-window":
            with sqlite3.connect(agent.rlog.DB_PATH) as con:
                con.execute("UPDATE reply_log SET replied_at=?", (now - agent.REPORT_FIRST_WINDOW - 1,))
        elif ledger_case == "already-tracked":
            agent.rlog.stage_opening_card(cid, 2, "a" * 64, f"{cid}:10", now)

    agent._reconcile_unconfirmed_openings(store, CFG, "own", set())

    agent._brain.opening.assert_not_called()
    agent.core_send.send.assert_not_called()


@pytest.mark.parametrize("existing_hold,expired", [(False, False), (True, False), (False, True)])
def test_confirmed_opening_with_no_pending_inbound_restores_only_missing_card(agent, store, monkeypatch,
                                                                           existing_hold, expired):
    send_card = MagicMock()
    monkeypatch.setattr(agent.location_card, "send_card", send_card)
    path = location_messages(agent, store)
    now = int(agent.time.time())
    with sqlite3.connect(path) as con:
        con.execute("UPDATE message_table SET send_time=?,content='Recruiting' WHERE message_id=10",
                    (now - (agent.RECOVERY_REPLY_MAX_AGE + 12 if expired else 12),))
    monkeypatch.setattr(agent, "find_data_dir", lambda: store.data_dir)
    agent._brain.opening.return_value = {"ok": True, "version": "a" * 64, "items": [
        {"seq": 1, "kind": "text", "content": "Recruiting", "delay_ms": 0},
        {"seq": 2, "kind": "location", "location": CARD, "delay_ms": 0},
    ]}
    agent.rlog.record_opening_evidence(CID, f"{CID}:10", "9", 1, "Recruiting", [])
    if existing_hold:
        # A newer opening configuration cannot silently replace a historical hold.
        agent.rlog.stage_opening_card(CID, 2, "b" * 64, f"{CID}:10", now)
        agent.rlog.defer_opening_card(CID, 2, "b" * 64, hold=True, detail="重复位置卡待核对")

    agent.drain(store, CFG)

    expected_detail = ("超过位置卡恢复时限，保留待核对" if expired else "重复位置卡待核对" if existing_hold
                       else "等待 Win 核对当前私聊，未重发开场文字")
    assert read(agent.rlog.DB_PATH, "SELECT state,text_id,error FROM opening_cards") == [
        ("held", f"{CID}:10", expected_detail)]
    assert not agent.rlog.pending_opening_cards(now + 60)
    agent.core_send.send.assert_not_called()
    send_card.assert_not_called()


def test_successful_fixed_opening_has_durable_text_receipt_even_without_a_card(agent, store):
    baseline(agent, store)
    add(store, "new", "New customer")
    agent._brain.opening.return_value = {"ok": True, "items": [
        {"seq": 1, "kind": "text", "content": "Recruiting", "delay_ms": 0},
    ]}
    assert agent.scan_added_contacts(store, CFG) == 1
    agent.drain(store, CFG)

    restarted = load_reply_store(agent.rlog.DB_PATH)
    assert restarted.opening_sent(CID)


def test_unreadable_history_does_not_replay_fixed_opening_for_a_known_conversation(agent, store, monkeypatch):
    store.sessions.return_value = [{"id": CID, "name": "Customer"}]
    agent._brain.opening.return_value = {"ok": True, "items": [
        {"seq": 1, "kind": "text", "content": "Recruiting", "delay_ms": 0},
    ]}
    agent._brain.chat.return_value = {"ok": True, "reply": "Answer"}
    monkeypatch.setattr(agent, "find_data_dir", lambda: store.data_dir)
    agent.rlog.record_incoming({"id": "12", "conv_id": CID, "conv_name": "Customer",
                               "text": "Can I interview today?", "type": 2, "time": int(agent.time.time()) - 10})

    agent.drain(store, CFG)

    assert [call.args[2] for call in agent.core_send.send.call_args_list] == ["Answer"]
