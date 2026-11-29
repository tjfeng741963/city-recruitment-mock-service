from __future__ import annotations

from unittest.mock import MagicMock

import pytest

from tests.agent_loader import load_autopilot


@pytest.fixture
def agent(tmp_path, monkeypatch):
    module = load_autopilot()
    # 不要把测试写进真实 .greeted.json
    monkeypatch.setattr(module, "_save_greeted", lambda seen: None)
    monkeypatch.setattr(module, "_load_greeted", lambda: set())
    module._brain = None
    return module


def _brain_with(state):
    brain = MagicMock()
    brain.opening_state.return_value = state
    return brain


def test_server_mark_blocks_repeat_opening(agent):
    """服务端说这个会话发过开场，就不再发，并补记本地 greeted。"""
    agent._is_first_contact = lambda cid, seen: True
    agent._brain = _brain_with({"ok": True, "sent": True, "sent_at": "2026-11-29 10:12:27",
                                "source": "conversation"})
    seen: set[str] = set()

    assert agent._opening_needed("S:customer", seen) is False
    assert "S:customer" in seen
    agent._brain.opening_state.assert_called_once_with("S:customer")


def test_server_says_not_sent_keeps_opening(agent):
    agent._is_first_contact = lambda cid, seen: True
    agent._brain = _brain_with({"ok": True, "sent": False, "sent_at": "", "source": ""})

    assert agent._opening_needed("S:customer", set()) is True


def test_unknown_state_falls_back_to_local_rule(agent):
    """查询失败不能把老客户当成新客户：退回本地判据（这里本地判为首次）。"""
    agent._is_first_contact = lambda cid, seen: True
    agent._brain = _brain_with({"ok": False, "sent": False, "detail": "timeout"})

    assert agent._opening_needed("S:customer", set()) is True


def test_magicmock_state_does_not_silently_skip_opening(agent):
    """测试/异常场景下返回非 dict，不能当成「已发」。"""
    agent._is_first_contact = lambda cid, seen: True
    agent._brain = MagicMock()  # opening_state 返回 MagicMock，不是 dict

    assert agent._opening_needed("S:customer", set()) is True


def test_local_greeted_still_short_circuits_without_http(agent):
    agent._is_first_contact = lambda cid, seen: False
    agent._brain = MagicMock()

    assert agent._opening_needed("S:customer", {"S:customer"}) is False
    agent._brain.opening_state.assert_not_called()


def test_had_reply_counts_type0_self_text(agent):
    """type=0 是我们发出去的文本（store 解不出正文），也算回过话。"""
    store = MagicMock()
    store.self_id.return_value = "1688858099955512"
    store.messages.return_value = [
        {"id": "1", "time": 100, "sender_id": "1688858099955512", "type": 1011, "text": ""},
        {"id": "2", "time": 200, "sender_id": "1688858099955512", "type": 0, "text": ""},
    ]

    assert agent._conversation_had_reply(store, "S:x", 1000) is True


def test_had_reply_ignores_system_message_only(agent):
    store = MagicMock()
    store.self_id.return_value = "1688858099955512"
    store.messages.return_value = [
        {"id": "1", "time": 100, "sender_id": "1688858099955512", "type": 1011, "text": ""},
    ]

    assert agent._conversation_had_reply(store, "S:x", 1000) is False
