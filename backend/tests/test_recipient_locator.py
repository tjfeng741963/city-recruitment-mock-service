"""会话定位：用企微本地未读游标当「我现在打开的是谁」的证据。

2026-12-14：昵称是单字（丰）、纯符号（-、?）或纯 emoji（🐟）时，
`_recipient_search_term` 用 `re.findall(r"[^\\W_...]+", name)` 取不到候选词，
`_opening_recovery_term_safe` 又要求长度 > 1，于是 `_sequence_block_reason()`
直接返回 `_RECIPIENT_BLOCKED`——那不是「找不准」，是压根没去找。

本模块提供第二条路：不靠客户起的名字，靠企微自己写的
`unread_conversation_table`。只读本地库，不碰键鼠、不发送。
"""
from __future__ import annotations

import importlib.util
import sqlite3
from pathlib import Path
from unittest.mock import MagicMock

import pytest

AGENT_DIR = Path(__file__).resolve().parents[2] / "agent"


@pytest.fixture
def locator():
    spec = importlib.util.spec_from_file_location(
        "recipient_locator", AGENT_DIR / "recipient_locator.py"
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def store_with(session_db: Path | None):
    """伪造 Store：只实现 _conn，其余留给用例覆盖。"""
    store = MagicMock()

    def connect(name):
        if session_db is None or name != "session.db":
            return None
        connection = sqlite3.connect(session_db)
        connection.row_factory = sqlite3.Row
        return connection

    store._conn.side_effect = connect
    return store


def make_session_db(tmp_path: Path, rows=(), *, with_table: bool = True) -> Path:
    path = tmp_path / "session.db"
    with sqlite3.connect(path) as connection:
        if with_table:
            connection.execute(
                "CREATE TABLE unread_conversation_table"
                "(conversation_id TEXT, begin_cursor INTEGER, current_cursor INTEGER, unread_count INTEGER)"
            )
            connection.executemany(
                "INSERT INTO unread_conversation_table VALUES (?,?,?,?)", rows
            )
    return path


# ── cursor_snapshot ──────────────────────────────────────────────────────────


def test_snapshot_reads_all_rows_even_when_unread_is_zero(locator, tmp_path):
    """已读会话 unread=0 也要拍进快照，否则「重新打开已读会话」永远无法确认。"""
    path = make_session_db(tmp_path, [("S:a", 10, 20, 3), ("S:b", 30, 40, 0)])
    assert locator.cursor_snapshot(store_with(path)) == {
        "S:a": (10, 20, 3),
        "S:b": (30, 40, 0),
    }


def test_snapshot_returns_empty_when_table_missing(locator, tmp_path):
    """企微版本不同可能没有这张表；读不到就是空字典，不是异常。"""
    path = make_session_db(tmp_path, with_table=False)
    assert locator.cursor_snapshot(store_with(path)) == {}


def test_snapshot_returns_empty_when_store_has_no_session_db(locator):
    assert locator.cursor_snapshot(store_with(None)) == {}


def test_snapshot_skips_rows_with_blank_conversation_id(locator, tmp_path):
    path = make_session_db(tmp_path, [("", 1, 2, 1), ("S:a", 1, 2, 1)])
    assert locator.cursor_snapshot(store_with(path)) == {"S:a": (1, 2, 1)}


# ── unread_targets ───────────────────────────────────────────────────────────


def test_unread_targets_keeps_only_rows_with_unread(locator, tmp_path):
    path = make_session_db(tmp_path, [("S:a", 0, 5, 0), ("S:b", 0, 9, 2), ("S:c", 0, 1, 1)])
    assert locator.unread_targets(store_with(path)) == {"S:b", "S:c"}


# ── advanced ─────────────────────────────────────────────────────────────────


def test_advanced_when_unread_cleared(locator):
    before = {"S:a": (10, 20, 3)}
    after = {"S:a": (10, 25, 0)}
    assert locator.advanced(before, after, "S:a") is True


def test_advanced_when_read_conversation_cursor_moves(locator):
    """已读会话 unread 一直是 0，靠 current_cursor 推进确认被重新打开。"""
    before = {"S:a": (10, 20, 0)}
    after = {"S:a": (10, 26, 0)}
    assert locator.advanced(before, after, "S:a") is True


def test_not_advanced_when_nothing_changed(locator):
    before = {"S:a": (10, 20, 1), "S:b": (0, 9, 1)}
    after = {"S:a": (10, 20, 1), "S:b": (0, 9, 1)}
    assert locator.advanced(before, after, "S:a") is False


def test_not_advanced_when_unread_grows(locator):
    """发送窗口里客户又发来一条：unread 变大是「新来信」，不是「我打开了它」。"""
    before = {"S:a": (10, 20, 1)}
    after = {"S:a": (10, 22, 2)}
    assert locator.advanced(before, after, "S:a") is False


def test_not_advanced_when_target_disappeared(locator):
    assert locator.advanced({"S:a": (10, 20, 1)}, {}, "S:a") is False


def test_not_advanced_when_target_absent_from_snapshot_before(locator):
    """打开前快照里没有这条，就无法证明是这次动作造成的。"""
    assert locator.advanced({}, {"S:a": (10, 20, 0)}, "S:a") is False


def test_advanced_only_reports_the_target(locator):
    before = {"S:a": (10, 20, 1), "S:b": (0, 9, 1)}
    after = {"S:a": (10, 20, 1), "S:b": (0, 15, 0)}
    assert locator.advanced(before, after, "S:a") is False
    assert locator.advanced(before, after, "S:b") is True


# ── has_route ────────────────────────────────────────────────────────────────


def test_has_route_for_unread_conversation(locator, tmp_path):
    path = make_session_db(tmp_path, [("S:a", 0, 5, 1)])
    store = store_with(path)
    assert locator.has_route(store, "S:a") is True


def test_has_route_for_conversation_near_top_of_list(locator, tmp_path):
    path = make_session_db(tmp_path, [("S:a", 0, 5, 0)])
    store = store_with(path)
    store.sessions.return_value = [{"id": "S:a"}, {"id": "S:x"}]
    assert locator.has_route(store, "S:a", window=2) is True


def test_no_route_for_conversation_outside_window(locator, tmp_path):
    path = make_session_db(tmp_path, [("S:far", 0, 5, 0)])
    store = store_with(path)
    store.sessions.return_value = [{"id": "S:x"}, {"id": "S:y"}]
    assert locator.has_route(store, "S:far", window=2) is False


def test_has_route_never_raises_on_unreadable_store(locator):
    store = MagicMock()
    store._conn.side_effect = sqlite3.Error("boom")
    store.sessions.side_effect = sqlite3.Error("boom")
    assert locator.has_route(store, "S:a") is False
