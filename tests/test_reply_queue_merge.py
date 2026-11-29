"""待回复队列的合并/复核逻辑（2026-11-29）。

覆盖两点：
1. `newer_pending` 能认出「同会话里更新的一条」，让 drain 放弃过期消息；
2. `has_history` 不会把本批刚合并掉的消息误判成历史（补发开场判定）。
"""

from __future__ import annotations

import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "agent"))

import reply_store  # noqa: E402

CONV = "S:1688858099955512_7881301178043258"
OTHER = "S:1688858099955512_7881300000000001"


@pytest.fixture()
def rlog(tmp_path, monkeypatch):
    monkeypatch.setattr(reply_store, "DB_PATH", tmp_path / "reply_log.db")
    reply_store.init()
    return reply_store


def _add(rlog, conv: str, message_id: str, stamp: int, text: str = "消息") -> None:
    assert rlog.record_incoming({
        "id": message_id,
        "conv_id": conv,
        "conv_name": "客户",
        "text": text,
        "type": 2,
        "time": stamp,
    })


def test_newer_pending_returns_later_message(rlog):
    _add(rlog, CONV, "100", 1_000)
    _add(rlog, CONV, "101", 1_010)
    _add(rlog, CONV, "102", 1_020)

    newer = rlog.newer_pending(CONV, "101", 1_010)

    assert newer is not None
    assert newer["message_id"] == "102"
    assert newer["in_text"] == "消息"


def test_newer_pending_none_for_latest_or_other_conversation(rlog):
    _add(rlog, CONV, "100", 1_000)
    _add(rlog, CONV, "101", 1_010)
    _add(rlog, OTHER, "200", 1_020)

    assert rlog.newer_pending(CONV, "101", 1_010) is None
    # 别的会话的新消息不能把这条挤掉
    assert rlog.newer_pending(OTHER, "200", 1_020) is None


def test_newer_pending_breaks_tie_by_row_order(rlog):
    """企微同一秒的两条消息：msg_time 相同，要按插入顺序认出后一条。"""
    _add(rlog, CONV, "100", 1_000, "1")
    _add(rlog, CONV, "101", 1_000, "1")

    newer = rlog.newer_pending(CONV, "100", 1_000)

    assert newer is not None and newer["message_id"] == "101"


def test_newer_pending_ignores_recipient_blocked(rlog):
    _add(rlog, CONV, "100", 1_000)
    _add(rlog, CONV, "101", 1_010)
    assert rlog.mark_recipient_blocked("101", CONV, "会话核验失败")

    assert rlog.newer_pending(CONV, "100", 1_000) is None


def test_has_history_ignores_same_batch_merge_skips(rlog):
    """首次接触的两条消息：一条被合并成 skipped，不能算成「聊过」。"""
    _add(rlog, CONV, "100", 1_000, "你好")
    _add(rlog, CONV, "101", 1_010, "在吗")
    rlog.mark_skipped("100", CONV, "同会话合并到最新一条")

    assert rlog.has_history(CONV, "101") is False


def test_has_history_detects_real_prior_reply(rlog):
    _add(rlog, CONV, "100", 1_000, "你们招什么岗位")
    rlog.mark_sent("100", CONV, "Agent", "组装、质检、扫描")
    _add(rlog, CONV, "101", 90_000, "明天带行李过去吗")

    assert rlog.has_history(CONV, "101") is True


# ── 发送前复核企微库（pick_newer_inbound）───────────────────────────────

def test_pick_newer_inbound_ignores_self_and_empty():
    messages = [
        {"id": "1", "time": 100, "sender_id": "me", "text": "上一句回复"},
        {"id": "2", "time": 110, "sender_id": "me", "text": "自己发的"},
        {"id": "3", "time": 120, "sender_id": "cust", "text": ""},
        {"id": "4", "time": 130, "sender_id": "cust", "text": "明天带行李过去吗"},
    ]

    newer = reply_store.pick_newer_inbound(messages, 100, "me")

    assert newer is not None
    assert newer["message_id"] == "4"
    assert newer["in_text"] == "明天带行李过去吗"


def test_pick_newer_inbound_none_when_only_self_or_older():
    messages = [
        {"id": "1", "time": 90, "sender_id": "cust", "text": "旧消息"},
        {"id": "2", "time": 100, "sender_id": "me", "text": "刚发的回复"},
    ]

    assert reply_store.pick_newer_inbound(messages, 100, "me") is None


def test_pick_newer_inbound_sees_identical_repeat():
    """客户连发两个「1」：第二条也要算更新，不能因为文案相同就放过。"""
    messages = [
        {"id": "1", "time": 100, "sender_id": "cust", "text": "1"},
        {"id": "2", "time": 110, "sender_id": "cust", "text": "1"},
    ]

    newer = reply_store.pick_newer_inbound(messages, 100, "me")

    assert newer is not None and newer["message_id"] == "2"


def test_pick_newer_inbound_accepts_type0_text():
    """type=0 是新版文本，store 解不出正文，但仍然是客户的话。"""
    messages = [
        {"id": "1", "time": 100, "sender_id": "me", "text": "上一句回复"},
        {"id": "2", "time": 110, "sender_id": "cust", "type": 0, "text": ""},
    ]

    newer = reply_store.pick_newer_inbound(messages, 100, "me")

    assert newer is not None
    assert newer["message_id"] == "2"
    assert newer["in_text"] == "[文本]"
