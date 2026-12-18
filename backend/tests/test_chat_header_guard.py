"""发送链路标题帧指纹保护（2026-12-15）。

工厂机 `_guard_recipient` / `_recipient_binding_enabled` / `_recipient_ocr_enabled`
全是 False：旧代码在步骤1 根本不截标题，于是第 2 步点击补丁把会话切走也没人发现，
正文与回车全发给了另一个会话（09:40 肖良→呼呼噜、09:48 lishaoxian→无敌小彬、
09:56 伟锅锅🕶→心想事陈）。

这里锁定：进会话后拍一帧标题区指纹（不认字，只比像素），步骤2（粘贴正文前）
或步骤3（回车前）发现指纹变了就中止，结果 blocked 且未发出。
"""

import sqlite3
from unittest.mock import MagicMock

import pytest

from tests.agent_loader import load_autopilot


@pytest.fixture
def recipient(tmp_path):
    agent = load_autopilot()
    path = tmp_path / "user.db"
    with sqlite3.connect(path) as db:
        db.execute("CREATE TABLE external_user_relation_v3(user_id, real_remarks, remarks)")
        db.execute("INSERT INTO external_user_relation_v3 VALUES ('one','','')")
    store = MagicMock()
    store.self_id.return_value = "self"
    store._conn.side_effect = lambda _: sqlite3.connect(path)
    store.contacts.return_value = {"one": "Same"}
    return agent, store


def send_with_frames(agent, store, monkeypatch, frames, *, evidence=None):
    monkeypatch.setattr(agent, "_guard_recipient", False)
    monkeypatch.setattr(agent, "_recipient_binding_enabled", False)
    monkeypatch.setattr(agent, "_recipient_ocr_enabled", False)
    monkeypatch.setattr(agent, "_outbound_snapshot", MagicMock(side_effect=[{}, {"22": "response"}]))
    monkeypatch.setattr(agent, "_chat_header_frame", MagicMock(side_effect=frames))
    monkeypatch.setattr(agent.win, "tap", MagicMock(), raising=False)
    events = []

    def fake_log(event, **kw):
        events.append((event, kw))

    monkeypatch.setattr(agent, "log", fake_log)

    def desktop_sender(_store, _term, _body, *, expect_id, verify_db, log):
        log("步骤0 前台就位")
        log("步骤1 已回车进入会话")
        log("步骤2 已清空输入框残留")
        log("步骤3 输入框校验通过")
        log("步骤4 已回车发送")
        return {"ok": True, "conversation_id": expect_id}

    agent.core_send.send.side_effect = desktop_sender
    result = agent._send_text(store, "Same", "S:self_one", "response", route="auto",
                              log_fn=MagicMock(), capture_recipient=evidence is not None, evidence=evidence)
    return result, events


def test_header_frame_change_before_body_paste_blocks_unsent(recipient, monkeypatch):
    """点击把会话切走：步骤2 发现标题帧变了，粘贴正文前中止，blocked。"""
    agent, store = recipient
    result, events = send_with_frames(agent, store, monkeypatch, [("h", "frame-a"), ("h", "frame-b")])
    assert result[0] == "blocked"
    reasons = [kw for event, kw in events if kw.get("verification_stage")]
    assert reasons and reasons[-1]["verification_stage"] == "heading_changed_before_send"
    assert reasons[-1]["outcome"] == "blocked"


def test_header_frame_change_before_enter_blocks(recipient, monkeypatch):
    """步骤2 没变、粘贴后回车前变了，同样拦下。"""
    agent, store = recipient
    frames = [("h", "frame-a"), ("h", "frame-a"), ("h", "frame-c")]
    result, events = send_with_frames(agent, store, monkeypatch, frames)
    assert result[0] == "blocked"
    stages = [kw.get("verification_stage") for _, kw in events if kw.get("verification_stage")]
    assert "heading_changed_before_send" in stages


def test_stable_header_frame_still_sends(recipient, monkeypatch):
    """会话没被切走时照常发送，不能误拦。"""
    agent, store = recipient
    frames = [("h", "frame-a"), ("h", "frame-a"), ("h", "frame-a")]
    result, _ = send_with_frames(agent, store, monkeypatch, frames)
    assert result[0] == "sent"
    agent.core_send.send.assert_called_once()


@pytest.mark.parametrize("current, target, allowed", [
    ((101, "original"), "S:self_one", True),
    ((101, "other"), "S:self_one", False),
    (None, "S:self_one", False),
    ((101, "original"), "S:self_two", False),
])
def test_cursor_verified_attachment_uses_original_frame_without_a_prior_heading(
        recipient, monkeypatch, current, target, allowed):
    agent, store = recipient
    monkeypatch.setattr(agent, "_recipient_proof", ("S:self_one", None))
    monkeypatch.setattr(agent, "_recipient_cursor_frame", (101, "original"))
    monkeypatch.setattr(agent, "_chat_header_frame", lambda: current)
    monkeypatch.setattr(agent, "_recipient_heading", lambda: (101, "now visible"))
    assert agent._recipient_unchanged(store, target) is allowed


def test_verified_outbound_keeps_the_card_route_open_when_heading_is_unavailable(recipient, monkeypatch):
    agent, store = recipient
    cid = "S:self_one"
    frame = (101, "original")
    monkeypatch.setattr(agent, "_recipient_heading", lambda: None)
    evidence = {}
    result, _ = send_with_frames(agent, store, monkeypatch, [frame] * 4, evidence=evidence)
    assert result[0] == "sent"
    assert evidence["confirmed_card_frame"] == frame
    assert agent._recipient_proof is None
    monkeypatch.setattr(agent, "_chat_header_frame", lambda: frame)
    monkeypatch.setattr(agent, "_opening_account_matches", lambda *_: True)
    monkeypatch.setattr(agent, "_brain", MagicMock())
    agent._brain.opening_card_permission.return_value = "allow"
    start, enter = agent._opening_card_guard(store, cid, "self", agent._reply_source_identity(), "v1", 2,
                                            evidence["confirmed_card_frame"])
    assert start()
    monkeypatch.setattr(agent, "_chat_header_frame", lambda: (101, "other"))
    assert not enter()


def test_missing_header_frame_never_blocks(recipient, monkeypatch):
    """截不到标题指纹（窗口不在前台等）按旧行为放行，交给发送后回读兜底。"""
    agent, store = recipient
    result, _ = send_with_frames(agent, store, monkeypatch, [None, None, None])
    assert result[0] == "sent"


def test_chat_pane_left_finds_boundary_in_narrow_and_wide_windows():
    """窄窗口（596x620）和带右侧面板的宽窗口（1024x694）分界都在会话列表右侧。"""
    agent = load_autopilot()
    for width, height, boundary in ((596, 620, 298), (1024, 694, 298)):
        pixels = bytearray(b"\x00" * (width * height * 4))
        for y in range(height):
            for x in range(width):
                offset = (y * width + x) * 4
                if x < boundary - 2:
                    pixels[offset:offset + 3] = b"\xd2\xd8\xe2"  # 列表底色（较暗）BGR
                elif x < boundary:
                    pixels[offset:offset + 3] = b"\xee\xee\xee"  # 分界线（浅灰，非会话底色）
                else:
                    pixels[offset:offset + 3] = b"\xfa\xf7\xf5"  # 会话区底色 (250,247,245) BGR
        left = agent._chat_pane_left(bytes(pixels), width, height)
        assert left is not None and boundary <= left <= boundary + 2
