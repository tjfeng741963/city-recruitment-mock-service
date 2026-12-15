"""客户发定位（企微 type=48）不能被当成空系统事件丢掉。

store 只对文本类型（2/573）提取正文，定位消息的 in_text 恒为空。此前这类
消息在 drain 里被判成「空系统事件」，既不推进节点也不回话，运营侧只看到
「消息没有文本（type=48）」（2026-11-20 线上反馈）。
"""
from __future__ import annotations

import importlib.util
import sqlite3
from pathlib import Path
from unittest.mock import MagicMock

import pytest

from tests.agent_loader import load_autopilot


@pytest.fixture
def agent(tmp_path, monkeypatch):
    module = load_autopilot()
    spec = importlib.util.spec_from_file_location(
        "hint_reply_store", Path(module.__file__).with_name("reply_store.py")
    )
    records = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(records)
    records.DB_PATH = tmp_path / "reply.db"
    records.init()
    monkeypatch.setattr(module, "rlog", records)
    return module


def inbound(mid=1, text="", kind=48):
    return {
        "id": str(mid),
        "conv_id": "S:customer",
        "conv_name": "Customer",
        "text": text,
        "type": kind,
        "sender_id": "customer",
        "time": 100,
    }


def test_location_message_turns_into_a_readable_hint(agent):
    hint = agent._inbound_hint({"in_text": "", "in_type": 48})
    assert hint, "定位消息必须有提示语，否则会被当成空系统事件跳过"
    assert "定位" in hint


def test_text_message_keeps_its_own_text(agent):
    assert agent._inbound_hint({"in_text": "  你好  ", "in_type": 2}) == "你好"


@pytest.mark.parametrize("kind", [1011, 1002, 0, None, "not-a-number"])
def test_system_and_unknown_types_stay_empty(agent, kind):
    # 加好友/撤回这类系统提示不能当成人话，否则 Agent 会开始回复系统消息。
    assert agent._inbound_hint({"in_text": "", "in_type": kind}) == ""


def test_image_type_keeps_the_old_skip_behaviour(agent):
    # 本次只放开定位；图片仍按空事件处理，避免一次性改变所有非文本消息。
    assert agent._inbound_hint({"in_text": "", "in_type": 3}) == ""


def test_location_is_recorded_and_yields_a_hint_end_to_end(agent):
    store = MagicMock()
    store.recent.return_value = [inbound()]
    # scan() 末尾会走 scan_unread()；这里不给未读游标数据库，让它直接返回 0。
    store._conn.return_value = None
    assert agent.scan(store, {"target": "all"}) == 1

    row = agent.rlog.pending()[0]
    assert (row["message_id"], row["in_type"], row["in_text"]) == ("1", 48, "")
    assert agent._inbound_hint(row)


@pytest.mark.parametrize("kind,shape,expected", [
    (2, "plain", "👍"),
    (2, "plain", "?"),
    (573, "plain", "？"),
    (573, "plain", "好"),
    (2, "plain", "1"),
    (0, "plain", "."),
    (573, "plain", "🙂"),
    (0, "fragment", "👍"),
    (0, "fragment", "好的"),
    (0, "fragment", "OK"),
    (0, "fragment", "?"),
    (2, "fragment", "？"),
    (573, "fragment", "！?"),
    (2, "fragment", "好"),
    (29, "plain", ""),
    (1011, "plain", ""),
    (2, "truncated", ""),
])
def test_scan_recovers_only_verified_text(agent, tmp_path, kind, shape, expected):
    path = tmp_path / "messages.db"
    glyph = (expected or "👍").encode("utf-8")

    def field(tag, body):
        return bytes((tag, len(body))) + body

    plain = field(0x0A, glyph)
    content = {
        "plain": plain,
        "fragment": field(0x0A, b"\x08\x00" + field(0x12, plain)),
        "truncated": plain[:-1],
    }[shape]
    with sqlite3.connect(path) as db:
        db.execute("CREATE TABLE message_table(conversation_id TEXT, message_id INTEGER, content_type INTEGER, content BLOB)")
        db.execute("INSERT INTO message_table VALUES ('S:customer', 1, ?, ?)", (kind, content))
    store = MagicMock()
    store.recent.return_value = [inbound(kind=kind)]
    store._conn.side_effect = lambda name: sqlite3.connect(path) if name == "message.db" else None
    assert agent.scan(store, {"target": "all"}) == 1
    row = agent.rlog.pending()[0]
    assert row["in_text"] == expected
    assert agent._inbound_hint(row) == expected
    agent.core_send.send.assert_not_called()


@pytest.mark.parametrize("kind,raw", [
    (16, b"\x0a\x07\x08\x00\x12\x03\x0a\x01?"),
    (2, b"\x0a\x07\x08\x00\x12\x03\x0a\x01?\x10\x01"),
    (0, b"\x0a\x07\x08\x00\x12\x03\x0a\x01\x00"),
    (573, b"\x0a\x07\x08\x00\x12\x03\x0a\x01\xff"),
    (2, b"\x0a\x03\x0a\x01?"),
    (573, b"\x0a\x02\x0a?"),
    (0, b"\x0a\x02?\x1c"),
    (2, b"\x0a\x02?\xff"),
])
def test_symbol_recovery_requires_complete_printable_text(agent, kind, raw):
    assert agent._decode_unreadable_text(raw, kind) == ""


def test_unread_scan_prefers_recovered_emoji_to_an_older_text(agent, tmp_path):
    path = tmp_path / "messages.db"
    with sqlite3.connect(path) as db:
        db.execute("CREATE TABLE message_table(conversation_id TEXT, message_id INTEGER, server_id INTEGER, content_type INTEGER, content BLOB)")
        db.execute("INSERT INTO message_table VALUES ('S:customer', 2, 102, 2, ?)", (b"\x0a\x04" + "👍".encode("utf-8"),))
        db.execute("CREATE TABLE unread_conversation_table(conversation_id TEXT, begin_cursor INTEGER, current_cursor INTEGER, unread_count INTEGER)")
        db.execute("INSERT INTO unread_conversation_table VALUES ('S:customer', 101, 102, 2)")

    def connect(_name):
        db = sqlite3.connect(path)
        db.row_factory = sqlite3.Row
        return db

    store = MagicMock()
    store._conn.side_effect = connect
    store.self_id.return_value = "self"
    store.sessions.return_value = [{"id": "S:customer", "name": "Customer"}]
    store.messages.return_value = [inbound(1, "旧消息", 2), inbound(2, "", 2)]
    assert agent.scan_unread(store, {"target": "all"}) == 1
    row, = agent.rlog.pending()
    assert (row["message_id"], row["in_text"]) == ("2", "👍")


@pytest.mark.parametrize("full,parsed", [("12月21日中午12点半", "月21日中午12点半"), ("[烟花]你好", "烟花]你好")])
def test_scan_restores_the_complete_text_instead_of_a_truncated_prefix(agent, tmp_path, full, parsed):
    path = tmp_path / "messages.db"
    text = full.encode()
    payload = bytes([10, len(text)+6, 8, 0, 18, len(text)+2, 10, len(text)]) + text
    with sqlite3.connect(path) as db:
        db.execute("CREATE TABLE message_table(conversation_id, message_id INTEGER, content_type, content)")
        db.execute("INSERT INTO message_table VALUES ('S:customer', 1, 2, ?)", (payload,))
        db.execute("INSERT INTO message_table VALUES ('S:customer', 2, 2, ?)", (payload[:-1],))
    store = MagicMock()
    store.recent.return_value = [inbound(1, parsed, 2), inbound(2, "保留", 2)]
    store._conn.side_effect = lambda name: sqlite3.connect(path)
    assert [row["text"] for row in agent._scan_recent_inbounds(store)] == [full, "保留"]
