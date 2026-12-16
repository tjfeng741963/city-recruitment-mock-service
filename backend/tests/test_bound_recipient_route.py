import json
import sqlite3
import sys
import time
from pathlib import Path
from subprocess import CompletedProcess
from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest

from tests.agent_loader import load_autopilot, load_reply_store


@pytest.fixture
def recipient(tmp_path):
    agent = load_autopilot()
    path = tmp_path / "user.db"
    with sqlite3.connect(path) as db:
        db.execute("CREATE TABLE external_user_relation_v3(user_id, real_remarks, remarks)")
        db.executemany("INSERT INTO external_user_relation_v3 VALUES (?,?,?)", [
            ("one", "RCP8K6AXH", ""), ("two", "", ""),
        ])
    store = MagicMock()
    store.self_id.return_value = "self"
    store._conn.side_effect = lambda _: sqlite3.connect(path)
    store.contacts.return_value = {"one": "Same", "two": "Same"}
    return agent, store, path


def confirm_target_cursor(agent, monkeypatch, cid):
    monkeypatch.setattr(agent, "_opening_account_matches", lambda *_: True)
    monkeypatch.setattr(agent, "_chat_header_frame", lambda: (1, "stable"))
    monkeypatch.setattr(agent.recipient_locator, "cursor_snapshot", MagicMock(side_effect=[
        {cid: (1, 2, 1)}, {cid: (1, 2, 0)},
    ]))


@pytest.mark.parametrize("status", ["awaiting", "verified"])
def test_contact_id_owns_the_only_searchable_remark_even_after_rename(recipient, status):
    agent, store, _ = recipient
    store.contacts.return_value["one"] = "Renamed contact"
    binding = {"status": status, "remark": "RCP8K6AXH"}
    assert agent._resolve_recipient(store, "S:self_one", binding) == (
        "RCP8K6AXH", "verified",
    )
    assert agent._resolve_recipient(store, "S:another_one", binding) == ("", "")


def test_same_name_is_searchable_without_binding(recipient):
    """2026-12-15：同名不再判冲突，未绑定也原样返回昵称作为搜索词。"""
    agent, store, path = recipient
    with sqlite3.connect(path) as db:
        db.execute("UPDATE external_user_relation_v3 SET real_remarks=''")
    assert agent._resolve_recipient(store, "S:self_one", None) == ("Same", "")
    assert agent._resolve_recipient(store, "S:self_two", None) == ("Same", "")


@pytest.mark.parametrize("change", ["moved", "duplicate", "name_collision", "reissued"])
def test_invalid_binding_never_falls_back_to_nickname(recipient, change):
    agent, store, path = recipient
    binding = {"status": "verified", "remark": "RCP8K6AXH"}
    with sqlite3.connect(path) as db:
        if change in {"moved", "duplicate"}:
            db.execute("UPDATE external_user_relation_v3 SET real_remarks='RCP8K6AXH' WHERE user_id='two'")
        if change == "moved":
            db.execute("UPDATE external_user_relation_v3 SET real_remarks='' WHERE user_id='one'")
    if change == "name_collision":
        store.contacts.return_value["two"] = "RCP8K6AXH"
    if change == "reissued":
        binding["status"] = "needs_confirmation"
    expected = "" if change == "reissued" else "needs_confirmation"
    assert agent._resolve_recipient(store, "S:self_one", binding) == ("", expected)



def test_unbound_nickname_shared_with_another_contacts_remark_is_searchable(recipient):
    agent, store, path = recipient
    store.contacts.return_value = {"one": "Bob", "two": "Alice"}
    with sqlite3.connect(path) as db:
        db.execute("UPDATE external_user_relation_v3 SET real_remarks='' WHERE user_id='one'")
        db.execute("UPDATE external_user_relation_v3 SET real_remarks='Bob' WHERE user_id='two'")
    assert agent._resolve_recipient(store, "S:self_one", None) == ("Bob", "")



@pytest.mark.parametrize(
    ("nickname", "change", "expected_status", "expected_enters"),
    [
        ("", "", "sent", 2),
        ("\u3164", "", "sent", 2),
        ("Same", "", "sent", 2),
        # 同名时仅原会话未读归零，窗口指纹保持一致。
        ("Same", "moved", "sent", 2),
        ("Same", "duplicate_remark", "sent", 2),
        ("Same", "nickname_collision", "sent", 2),
        # 2026-12-08：标题读成别人不再阻断。标题认字路线已废弃
        # （docs/收件人核验-OCR路线废弃-20261208.md），落点交给发送后回读
        # message.db 的 conversation_id 兜底。
        ("Same", "wrong_title", "sent", 2),
        ("Same", "moved_before_paste", "blocked", 1),
        ("Same", "moved_before_enter", "blocked", 1),
    ],
)
def test_nonpilot_send_uses_only_the_current_peer_unique_remark(
    recipient, monkeypatch, nickname, change, expected_status, expected_enters,
):
    agent, store, path = recipient
    cid, remark = "S:self_one", "RCP8K6AXH"
    store.contacts.return_value["one"] = nickname
    confirm_target_cursor(agent, monkeypatch, cid)
    if change in {"moved", "duplicate_remark"}:
        with sqlite3.connect(path) as db:
            db.execute("UPDATE external_user_relation_v3 SET real_remarks=? WHERE user_id='two'", (remark,))
            if change == "moved":
                db.execute("UPDATE external_user_relation_v3 SET real_remarks='' WHERE user_id='one'")
    elif change == "nickname_collision":
        store.contacts.return_value["two"] = remark
    monkeypatch.setattr(agent, "_guard_recipient", True)
    monkeypatch.setattr(agent, "_recipient_binding_enabled", False)
    monkeypatch.setattr(agent, "_recipient_heading", lambda: (1, b"heading"))
    monkeypatch.setattr(agent, "_recognize_recipient_heading", lambda *_: (
        "Other contact" if change == "wrong_title" else "Same" if change == "moved" else remark
    ))
    monkeypatch.setattr(agent, "_recipient_search_field", MagicMock(
        side_effect=[(1, b"before"), (1, b"after"), (1, b"after"), None],
    ))
    monkeypatch.setattr(agent, "_outbound_snapshot", MagicMock(side_effect=[{}, {"22": "response"}]))
    presses = MagicMock()
    monkeypatch.setattr(agent.win, "tap", presses, raising=False)

    def move_remark():
        with sqlite3.connect(path) as db:
            db.execute("UPDATE external_user_relation_v3 SET real_remarks='' WHERE user_id='one'")
            db.execute("UPDATE external_user_relation_v3 SET real_remarks=? WHERE user_id='two'", (remark,))

    def desktop_sender(_store, _term, _body, *, expect_id, verify_db, log):
        log("步骤0 前台就位")
        agent.win.hotkey("ctrl", "v")
        agent.win.tap("enter")
        log("步骤1 已回车进入会话")
        if change == "moved_before_paste":
            move_remark()
        agent.win.hotkey("ctrl", "v")
        log("步骤3 输入框校验通过")
        if change == "moved_before_enter":
            move_remark()
        agent.win.tap("enter")
        return {"ok": True, "conversation_id": expect_id}

    agent.core_send.send.side_effect = desktop_sender
    result = agent._send_text(store, nickname, cid, "response", route="auto", log_fn=MagicMock())

    if expected_enters:
        agent.core_send.send.assert_called_once()
        args, kwargs = agent.core_send.send.call_args
        # When another contact uses our remark as their nickname, only our own
        # nickname is distinct. The sender still has to prove the target cursor.
        assert args == (store, "Same" if change in {"moved", "nickname_collision"} else remark, "response")
        assert kwargs["expect_id"] == cid
        assert kwargs["verify_db"] is True
    else:
        agent.core_send.send.assert_not_called()
    assert result[0] == expected_status
    assert presses.call_count == expected_enters
    if result[0] == "sent":
        assert result[2] == f"{cid}:22"


@pytest.mark.parametrize("change", ["none", "moved_before_paste", "collision_before_enter"])
def test_managed_unbound_send_rechecks_local_recipient(recipient, monkeypatch, change):
    agent, store, path = recipient
    cid, remark = "S:self_one", "RCP8K6AXH"
    monkeypatch.setattr(agent, "_guard_recipient", True)
    monkeypatch.setattr(agent, "_recipient_binding_enabled", True)
    monkeypatch.setattr(agent, "_recipient_ocr_enabled", False)
    monkeypatch.setattr(agent.remote_cfg, "recipient_binding_account_active", lambda account: account == "self")
    monkeypatch.setattr(agent.remote_cfg, "recipient_bindings", lambda _: {})
    monkeypatch.setattr(agent, "_recipient_heading", lambda: (1, b"heading"))
    monkeypatch.setattr(agent, "_recipient_search_field", MagicMock(
        side_effect=[(1, b"before"), (1, b"after"), (1, b"after"), None],
    ))
    monkeypatch.setattr(agent, "_outbound_snapshot", MagicMock(side_effect=[{}, {"22": "response"}]))
    presses = MagicMock()
    monkeypatch.setattr(agent.win, "tap", presses, raising=False)

    def desktop_sender(_store, term, _body, *, expect_id, verify_db, log):
        assert term == remark
        log("步骤0 前台就位")
        agent.win.hotkey("ctrl", "v")
        agent.win.tap("enter")
        log("步骤1 已回车进入会话")
        if change == "moved_before_paste":
            with sqlite3.connect(path) as db:
                db.execute("UPDATE external_user_relation_v3 SET real_remarks='' WHERE user_id='one'")
                db.execute("UPDATE external_user_relation_v3 SET real_remarks=? WHERE user_id='two'", (remark,))
        agent.win.hotkey("ctrl", "v")
        log("步骤3 输入框校验通过")
        if change == "collision_before_enter":
            store.contacts.return_value["two"] = remark
        agent.win.tap("enter")
        return {"ok": True, "conversation_id": expect_id}

    agent.core_send.send.side_effect = desktop_sender
    status, _, _ = agent._send_text(store, "Same", cid, "response", route="auto", log_fn=MagicMock())

    # 2026-12-15：同名碰撞不再拦，只有备注被移走导致搜索词变化才在回车前拦下
    expected_sent = change != "moved_before_paste"
    assert status == ("sent" if expected_sent else "blocked")
    assert presses.call_count == (2 if expected_sent else 1)


@pytest.mark.parametrize("failure", ["", "unchanged_search", "wrong_search", "wrong_chat", "focus_changed"])
def test_bound_send_checks_both_enters(recipient, monkeypatch, failure):
    agent, store, _ = recipient
    cid = "S:self_one"
    route = {"status": "verified", "remark": "RCP8K6AXH"}
    monkeypatch.setattr(agent, "_recipient_binding_enabled", True)
    monkeypatch.setattr(agent.remote_cfg, "recipient_binding_account_active", lambda me: me == "self")
    monkeypatch.setattr(agent.remote_cfg, "recipient_bindings", lambda me: {cid: route})
    empty, typed = (1, b"empty"), (1, b"search")
    captures = [empty, empty if failure == "unchanged_search" else typed, typed, None]
    monkeypatch.setattr(agent, "_recipient_search_field", MagicMock(side_effect=captures))
    heading = (1, b"heading")
    final = (2, b"heading") if failure == "focus_changed" else heading
    monkeypatch.setattr(agent, "_recipient_heading", MagicMock(side_effect=[heading, heading, heading, final]))
    monkeypatch.setattr(agent, "_outbound_snapshot", MagicMock(side_effect=[{}, {"22": "response"}]))
    monkeypatch.setattr(agent, "_recognize_recipient_heading", lambda frame, _: (
        "Same" if (frame == typed and failure == "wrong_search") or
        (frame == heading and failure == "wrong_chat") else route["remark"]
    ))
    inputs = MagicMock()
    monkeypatch.setattr(agent.win, "tap", inputs, raising=False)

    def desktop_sender(active_store, term, body, *, expect_id, verify_db, log):
        assert term == route["remark"]
        log("步骤0 前台就位")
        agent.win.tap("enter")
        log("步骤1 已回车进入会话")
        log("步骤3 输入框校验通过")
        agent.win.tap("enter")
        return {"ok": True, "conversation_id": expect_id}

    agent.core_send.send.side_effect = desktop_sender
    result = agent._send_text(store, "Same", cid, "response", route="auto", log_fn=MagicMock())
    # 2026-12-08：`wrong_chat` 是「标题读成别的人名」，属认字路线，不再阻断。
    # 仍然阻断的三项都是像素事实，与 OCR 无关：
    #   unchanged_search / wrong_search —— 搜索框没出现新内容
    #   focus_changed —— 标题帧真的换了（窗口在回车前被切走）
    blocked = failure in {"unchanged_search", "wrong_search", "focus_changed"}
    assert result[0] == ("blocked" if blocked else "sent")
    expected_enters = (1 if failure == "focus_changed" else 0) if blocked else 2
    assert inputs.call_count == expected_enters


@pytest.mark.parametrize(
    ("name", "language"),
    [
        ("Dark", "en-US"),
        ("RCP8K6AXH", "en-US"),
        ("Alice-23", "en-US"),
        ("小明", "zh-Hans-CN"),
        ("Evans_峰", "zh-Hans-CN"),
        ("1", "zh-Hans-CN"),
    ],
)
def test_recipient_ocr_uses_language_for_expected_name(monkeypatch, name, language):
    agent = load_autopilot()
    monkeypatch.setenv("SystemRoot", r"C:\Windows")

    def recognize(command, *, env, **_):
        selected = env.get("CITY_RECRUIT_HEADING_LANGUAGE", "zh-Hans-CN")
        # As seen on Windows, Chinese OCR can misread an English name.
        result = name if selected == language else "unrelated title"
        return CompletedProcess(command, 0, stdout=result.encode("utf-8"))

    monkeypatch.setattr(agent.subprocess, "run", recognize)
    assert agent._recognize_recipient_heading((1, b"heading"), name) == name


@pytest.mark.parametrize(("name", "first", "fallback_used"), [
    ("\u91ca\u6000", "", True),
    ("\u91ca\u6000", "\u5176\u4ed6\u8054\u7cfb\u4eba", False),
    ("Dark", "", False),
])
def test_title_ocr_uses_grayscale_only_after_empty_chinese_read(monkeypatch, name, first, fallback_used):
    agent = load_autopilot()
    monkeypatch.setenv("SystemRoot", r"C:\Windows")
    used = []

    def recognize(command, *, env, **_):
        frame = Path(env["CITY_RECRUIT_HEADING_IMAGE"]).read_bytes()
        used.append(frame)
        return CompletedProcess(command, 0, stdout=(first if frame == b"mono" else name).encode("utf-8"))

    monkeypatch.setattr(agent.subprocess, "run", recognize)
    result = agent._recognize_recipient_heading((1, b"mono", b"gray"), name)
    assert result == (name if fallback_used else first)
    assert used == ([b"mono", b"gray"] if fallback_used else [b"mono"])


@pytest.mark.parametrize("heading", [None, (42, b"another contact")])
def test_missing_or_different_title_never_blocks_the_send(monkeypatch, heading):
    """标题截不到、或读成别人，都不再阻断发送（2026-12-08 产品决定）。

    见 docs/收件人核验-OCR路线废弃-20261208.md：标题识别整条路线不参与判定，
    认字结果一律丢弃。落点由发送后回读 message.db 的 conversation_id 兜底。
    """
    agent = load_autopilot()
    store = MagicMock()
    store.self_id.return_value = "self"
    store.contacts.return_value = {"one": "Dark"}
    monkeypatch.setattr(agent, "_guard_recipient", True)
    monkeypatch.setattr(agent, "_recipient_heading", lambda: heading)
    monkeypatch.setattr(agent, "_recognize_recipient_heading", lambda *_: "Another contact")
    monkeypatch.setattr(agent, "_outbound_snapshot", MagicMock(side_effect=[{}, {"22": "response"}]))
    presses = MagicMock()
    monkeypatch.setattr(agent.win, "tap", presses, raising=False)

    def desktop_sender(_store, _term, _body, *, expect_id, verify_db, log):
        log("\u6b65\u9aa40 foreground")
        agent.win.tap("enter")
        log("\u6b65\u9aa41 selected")
        log("\u6b65\u9aa43 before send")
        agent.win.tap("enter")
        return {"ok": True, "conversation_id": expect_id}

    agent.core_send.send.side_effect = desktop_sender
    result = agent._send_text(store, "Dark", "S:self_one", "response", route="opening", log_fn=MagicMock())

    assert result[0] == "sent"
    assert presses.call_count == 2



@pytest.mark.parametrize("glyph, recognized, competitor, verified", [
    ("wave", "小e(工作时间09·18点)", "", True),
    ("dot", "小e(工作时间09·18点)", "", False),
    ("wave", "小e(工作时间09·8点)", "", False),
    ("wave", "小e(工作时间09·18点)", "小e（工作时间09·18点）", False),
])
def test_mixed_title_requires_the_whole_title_and_wave_pixels(recipient, monkeypatch, glyph, recognized, competitor, verified):
    agent, store, path = recipient
    name = "小e（工作时间09~18点）"
    store.contacts.return_value = {"one": name}
    if competitor:
        with sqlite3.connect(path) as db:
            db.execute("UPDATE external_user_relation_v3 SET remarks=? WHERE user_id='two'", (competitor,))
    raster, rect = title_raster(glyph)
    monkeypatch.setattr(agent, "_recognize_recipient_heading", lambda *_: "小e")
    monkeypatch.setattr(agent, "_read_native_title_words", lambda *_: (recognized, [rect]), raising=False)
    heading = (1, b"mono", b"gray", raster)
    assert agent._verified_recipient_heading(heading, name, store, "self", "S:self_one") is verified


def title_raster(glyph):
    if glyph == "wave":
        rows = ["..##......", ".#..#...#.", "#....###..", ".........."]
    else:
        rows = ["..........", "....##....", "....##....", ".........."]
    pixels = bytes(0 if char == "#" else 255 for row in rows for char in row)
    return (10, 4, pixels), [0, 0, 10, 4]


@pytest.mark.parametrize("changed", [False, True])
def test_mixed_title_send_rechecks_live_frame_before_body_paste(recipient, monkeypatch, changed):
    agent, store, path = recipient
    with sqlite3.connect(path) as db:
        db.execute("UPDATE external_user_relation_v3 SET real_remarks=''")
    name = "小e（工作时间09~18点）"
    cid = "S:self_one"
    store.contacts.return_value = {"one": name}
    raster, rect = title_raster("wave")
    frame = (1, b"mono", b"gray", raster)
    frames = [frame, frame, (2, *frame[1:]) if changed else frame, frame, frame]
    monkeypatch.setattr(agent, "_guard_recipient", True)
    monkeypatch.setattr(agent, "_recipient_heading", MagicMock(side_effect=frames))
    monkeypatch.setattr(agent, "_recognize_recipient_heading", lambda *_: "小e")
    monkeypatch.setattr(agent, "_read_native_title_words", lambda *_: ("小e(工作时间09·18点)", [rect]), raising=False)
    monkeypatch.setattr(agent, "_recipient_search_field", MagicMock(
        side_effect=[(1, b"before"), (1, b"after"), (1, b"after"), None],
    ))
    monkeypatch.setattr(agent, "_outbound_snapshot", MagicMock(side_effect=[{}, {"22": "response"}]))
    pressed, pasted = MagicMock(), MagicMock()
    monkeypatch.setattr(agent.win, "tap", pressed, raising=False)
    monkeypatch.setattr(agent.win, "hotkey", pasted, raising=False)

    def desktop_sender(_store, _term, _body, *, expect_id, verify_db, log):
        log("步骤0 前台就位")
        agent.win.hotkey("ctrl", "v")
        agent.win.tap("enter")
        log("步骤1 已回车进入会话")
        agent.win.hotkey("ctrl", "v")
        log("步骤3 输入框校验通过")
        agent.win.tap("enter")
        return {"ok": True, "conversation_id": expect_id}

    agent.core_send.send.side_effect = desktop_sender
    result = agent._send_text(store, name, cid, "response", route="auto", log_fn=MagicMock())
    assert result[0] == ("blocked" if changed else "sent")
    assert pressed.call_count == pasted.call_count == (1 if changed else 2)


def test_title_width_equivalent_contacts_are_searchable():
    """2026-12-15：全角/半角视觉等价同名不再判冲突。"""
    agent = load_autopilot()
    store = MagicMock()
    store.self_id.return_value = "self"
    store.contacts.return_value = {"one": "小e（工作时间09~18点）", "two": "小e(工作时间09~18点)"}
    assert agent._local_recipient_term(store, "S:self_one") == "小e（工作时间09~18点）"

@pytest.mark.parametrize(("name", "native", "verified"), [
    ("松下11/30温志添", "松 下 11 / 30 温 志 添", True),
    ("松下11/30温志添", "松 下 11 / 30 志 添", False),
    ("O_o", "0 0", False),
])
def test_current_heading_can_use_exact_native_size_ocr_only(recipient, monkeypatch, name, native, verified):
    agent, store, _ = recipient
    raster, _ = title_raster("dot")
    read_native = MagicMock(return_value=(native, []))
    monkeypatch.setattr(agent, "_recognize_recipient_heading", lambda *_: "")
    monkeypatch.setattr(agent, "_read_native_title_words", read_native)
    assert agent._verified_recipient_heading((1, b"mono", b"gray", raster), name, store, "self", "S:self_one") is verified
    read_native.assert_called_once()


@pytest.mark.parametrize(("primary", "gray", "verified"), [
    ("林绿", "林 缘", True),
    ("林绿", "林", False),
    ("同名联系人", "林 缘", False),
])
def test_grayscale_recovers_nonempty_misread_but_not_a_competing_contact(
    recipient, monkeypatch, primary, gray, verified,
):
    agent, store, _ = recipient
    store.contacts.return_value = {"one": "林缘", "two": "同名联系人"}
    monkeypatch.setenv("SystemRoot", r"C:\Windows")
    raster, _ = title_raster("dot")
    monkeypatch.setattr(agent, "_read_native_title_words", lambda *_: ("", []))

    def recognize(command, *, env, **_):
        frame = Path(env["CITY_RECRUIT_HEADING_IMAGE"]).read_bytes()
        return CompletedProcess(command, 0, stdout=(primary if frame == b"mono" else gray).encode("utf-8"))

    monkeypatch.setattr(agent.subprocess, "run", recognize)
    heading = (1, b"mono", b"gray", raster)
    assert agent._verified_recipient_heading(heading, "林缘", store, "self", "S:self_one") is verified


def test_title_failure_never_blocks_or_pauses_the_resident_sender(recipient, monkeypatch, tmp_path):
    """标题读出「Wrong chat」也不拦、不暂停、不留发送异常。

    2026-12-08：标题识别路线整体废弃（docs/收件人核验-OCR路线废弃-20261208.md）。
    旧规格要求 conflict 必须拦下，线上代价是 8 个会话零回复；现在改为静默放行，
    落点交给发送后回读 message.db。
    """
    agent, store, _ = recipient
    monkeypatch.setattr(agent, "_guard_recipient", True)
    monkeypatch.setattr(agent, "_recipient_heading", lambda: (1, b"heading"))
    monkeypatch.setattr(agent, "_recognize_recipient_heading", lambda *_: "Wrong chat")
    monkeypatch.setattr(agent, "_reply_desktop_active", lambda: True)
    monkeypatch.setattr(agent, "_outbound_snapshot", MagicMock(side_effect=[{}, {"22": "response"}]))
    monkeypatch.setattr(agent, "CLIENT_STATE_PATH", tmp_path / "client-state.json")
    brain = MagicMock(reply_mode_status={"effective": "agent"})
    brain.sync_reply_mode.return_value = True
    monkeypatch.setattr(agent, "_brain", brain)
    events = MagicMock()
    monkeypatch.setattr(agent, "log", events)
    monkeypatch.setattr(agent.win, "tap", MagicMock(), raising=False)

    def desktop_sender(_store, _term, _body, *, expect_id, verify_db, log):
        log("步骤0 前台就位")
        agent.win.tap("enter")
        log("步骤1 已回车进入会话")
        log("步骤3 输入框校验通过")
        agent.win.tap("enter")
        return {"ok": True, "conversation_id": expect_id}

    agent.core_send.send.side_effect = desktop_sender
    status, *_ = agent._send_text(store, "Same", "S:self_one", "response", route="auto", log_fn=MagicMock())
    assert status == "sent"
    assert agent._check_reply_mode("online") is True
    state = json.loads((tmp_path / "reply-mode-state.json").read_text(encoding="utf-8"))
    assert state["send_issue"] == ""
    assert state["ready"] is True
    # 不再产生任何 heading 类拦截事件（verification_stage 一律不出现 heading_*）
    assert not [call for call in events.call_args_list
                if str(call.kwargs.get("verification_stage") or "").startswith("heading")]


@pytest.mark.parametrize(("other_nickname", "visible_heading", "term", "status"), [
    ("其他人", "😔 梦醒时分 °", "梦醒时分", "sent"),
    # 标题只显示出短名（认不出 emoji/空格）不再阻断，见
    # docs/收件人核验-OCR路线废弃-20261208.md。
    ("其他人", "梦醒时分", "梦醒时分", "sent"),
    ("小梦醒时分", "梦醒时分", "梦醒时分", "sent"),
])
def test_short_special_search_term_never_replaces_full_recipient_proof(
    recipient, monkeypatch, other_nickname, visible_heading, term, status,
):
    agent, store, path = recipient
    cid, name = "S:self_one", "😔 梦醒时分 °"
    with sqlite3.connect(path) as db:
        db.execute("UPDATE external_user_relation_v3 SET real_remarks='' WHERE user_id='one'")
    store.contacts.return_value = {"one": name, "two": other_nickname}
    confirm_target_cursor(agent, monkeypatch, cid)
    monkeypatch.setattr(agent, "_recipient_ocr_enabled", False)
    monkeypatch.setattr(agent, "_recipient_heading", lambda: (1, b"heading"))
    monkeypatch.setattr(agent, "_recognize_recipient_heading", lambda *_: visible_heading)
    monkeypatch.setattr(agent, "_recipient_search_field", MagicMock(side_effect=[(1, b"before"), (1, b"after"), (1, b"after"), None]))
    monkeypatch.setattr(agent, "_outbound_snapshot", MagicMock(side_effect=[{}, {"22": "response"}]))
    presses = MagicMock()
    monkeypatch.setattr(agent.win, "tap", presses, raising=False)

    def sender(_store, _term, _body, *, expect_id, verify_db, log):
        log("步骤0 前台就位")
        agent.win.tap("enter")
        log("步骤1 已回车进入会话")
        log("步骤3 输入框校验通过")
        agent.win.tap("enter")
        return {"ok": True, "conversation_id": expect_id}

    agent.core_send.send.side_effect = sender
    assert agent._send_text(store, name, cid, "response", route="auto", log_fn=MagicMock())[0] == status
    if term:
        assert agent.core_send.send.call_args.args[1] == term
    else:
        agent.core_send.send.assert_not_called()
    assert presses.call_count == (2 if status == "sent" else 0)


def test_short_search_does_not_drop_underscores_ignored_by_the_title_guard(recipient):
    agent, store, path = recipient
    with sqlite3.connect(path) as db:
        db.execute("UPDATE external_user_relation_v3 SET real_remarks='' WHERE user_id='one'")
    store.contacts.return_value = {"one": "__Cheryl__"}
    assert agent._recipient_search_term(store, "one", "__Cheryl__") == "__Cheryl__"


@pytest.mark.parametrize(("nickname", "other_title", "expected"), [
    ("␣🍀小林！", "", "小林"),
    ("🍀•小 林 / 婷婷招聘⭐", "", "婷婷招聘"),
    # 2026-12-15：同名/互为子串不再判冲突，拆出的词照常使用
    ("😔 梦醒时分 °", "梦醒时分招聘", "梦醒时分"),
    ("郑启江 Andy", "", "Andy"),
    ("郑启江 Andy", "Andy招聘", "郑启江"),
    ("郑启江 Andy", "Andy招聘 郑启江同城", "Andy"),
    ("Mira Orion", "", "Orion"),
    ("Mira Orion", "ORION 招聘", "Mira"),
    ("Mira Orion", "ORION 招聘 MIRA", "Orion"),
    ("A B C", "", ""),
    # 2026-12-14：唯一昵称不再因字符类型被判死，`0℃` 原样搜索。
    ("0℃", "0℃", "0℃"),
    (":  )", "", ""),
])
def test_search_term_uses_native_alias_without_conflict(recipient, nickname, other_title, expected):
    agent, store, path = recipient
    with sqlite3.connect(path) as db:
        db.execute("UPDATE external_user_relation_v3 SET real_remarks=''")
    store.contacts.return_value = {"one": nickname, "two": "Other"}
    store.sessions.return_value = [{"id": "R:competing-search-result", "name": other_title}]
    assert agent._recipient_search_term(store, "one", nickname) == expected


def test_multi_word_nickname_in_cased_contact_and_group_uses_safe_word(recipient):
    """2026-12-15：多词名拆出的词即使与群名/联系人互为子串也照常搜索。"""
    agent, store, path = recipient
    with sqlite3.connect(path) as db:
        db.execute("UPDATE external_user_relation_v3 SET real_remarks=''")
    store.contacts.return_value = {"one": "Mira Orion", "two": "ORION招聘"}
    store.sessions.return_value = [{"id": "R:competing-search-result", "name": "MIRA报名群"}]

    assert agent._recipient_search_term(store, "one", "Mira Orion") == "Orion"


def test_verified_remark_with_space_keeps_its_exact_value(recipient):
    agent, store, path = recipient
    with sqlite3.connect(path) as db:
        db.execute("UPDATE external_user_relation_v3 SET real_remarks='张三 13800138000' WHERE user_id='one'")
    assert agent._recipient_search_term(store, "one", "张三 13800138000", preserve=True) == "张三 13800138000"


def test_short_primary_remark_is_searchable_itself(recipient):
    agent, store, path = recipient
    cid = "S:self_one"
    store.contacts.return_value = {"one": "风", "two": "风"}
    with sqlite3.connect(path) as db:
        db.execute("UPDATE external_user_relation_v3 SET real_remarks='风',remarks='RCP8K6AXH' WHERE user_id='one'")

    assert agent._recipient_term_for_send(store, cid) == "风"
    assert agent._recipient_search_term(store, "one", "风", preserve=True) == "风"


@pytest.mark.parametrize("blocked_by", ["punctuation", "misrouted_search"])
def test_unsearchable_verified_recipient_holds_without_blocking_next_reply(
        recipient, monkeypatch, tmp_path, blocked_by):
    agent, store, path = recipient
    blocked, following = "S:self_one", "S:self_two"
    binding = {"status": "verified", "remark": "¯" if blocked_by == "punctuation" else "RCP8K6AXH"}
    if blocked_by == "punctuation":
        with sqlite3.connect(path) as db:
            db.execute("UPDATE external_user_relation_v3 SET real_remarks='¯' WHERE user_id='one'")
    store.contacts.return_value["two"] = "Second customer"
    store.sessions.return_value = ([{"id": "R:competing", "name": "RCP8K6AXH面试群"}]
                                   if blocked_by == "misrouted_search" else [])
    store.messages.return_value = []
    assert agent._resolve_recipient(store, blocked, binding) == (binding["remark"], "verified")
    search = agent._recipient_search_term(store, "one", binding["remark"], preserve=True)

    ledger_path = tmp_path / "reply.db"
    ledger = load_reply_store(ledger_path)
    ledger.queue_context("self", "epoch")
    if blocked_by == "misrouted_search":
        ledger.hold_misrouted_search("self", "one", agent._picker_search_digest(search))
        assert search == binding["remark"]
    else:
        assert not search
    stamp = int(time.time()) - 30
    kind, inbound = (38, "") if blocked_by == "punctuation" else (2, "When is the interview?")
    for mid, cid, peer, name, kind, body in (
        (1, blocked, "one", "Same", kind, inbound),
        (2, following, "two", "Second customer", 2, "Where is the office?"),
    ):
        assert ledger.record_incoming({
            "id": mid, "conv_id": cid, "conv_name": name, "sender_id": peer,
            "is_self": False, "type": kind, "text": body, "time": stamp + mid,
        })

    brain = MagicMock(reply_provider="agent")
    brain.flow.return_value = {"nodes": []}
    brain.opening.return_value = {"ok": False, "items": []}
    brain.chat.return_value = {"ok": True, "reply": "100 Main St", "trace_id": "reply-trace"}
    send = MagicMock(return_value=("sent", "confirmed", "3"))
    monkeypatch.setattr(agent, "rlog", ledger)
    monkeypatch.setattr(agent, "_brain", brain)
    monkeypatch.setattr(agent, "_send_text", send)
    monkeypatch.setattr(agent, "_recipient_binding_enabled", True)
    monkeypatch.setattr(agent, "_guard_recipient", True)
    monkeypatch.setattr(agent, "_flow_state", agent.flow_state_mod.FlowState(tmp_path / "flow.db"))
    monkeypatch.setattr(agent, "GREET_STATE", tmp_path / ".greeted.json")
    agent._save_greeted({blocked, following})
    monkeypatch.setattr(agent.remote_cfg, "takeover_sessions", set)
    monkeypatch.setattr(agent.remote_cfg, "abandoned_sessions", set)
    monkeypatch.setattr(agent.remote_cfg, "recipient_binding_account_active", lambda account: account == "self")
    monkeypatch.setattr(agent.remote_cfg, "recipient_bindings", lambda _: {blocked: binding})

    stats = agent.drain(store, {"target": "all", "cooldown": 0})

    assert (stats["blocked"], stats["sent"]) == (1, 1)
    brain.chat.assert_called_once()
    assert brain.chat.call_args.args == ("Where is the office?", following)
    send.assert_called_once()
    assert send.call_args.args[2] == following
    reopened_ledger = load_reply_store(ledger_path)
    assert reopened_ledger.pending(include_failed=True) == []
    queue = reopened_ledger.queue_snapshot("self")
    assert queue["executable"] == 0
    assert [(item["conv_id"], item["state"]) for item in queue["items"]] == [(blocked, "held")]
    rows = {row["conv_id"]: row for row in reopened_ledger.recent()}
    assert (rows[blocked]["status"], rows[blocked]["attempts"], rows[blocked]["in_type"]) == (
        "held", 0, 38 if blocked_by == "punctuation" else 2,
    )
    assert rows[following]["status"] == "sent"


def test_encrypted_peer_session_alias_is_searchable_with_same_name_contact(recipient, monkeypatch):
    """2026-12-15：会话名与其他联系人同名不再判冲突，加密 peer 照常搜索发送。"""
    agent, store, _ = recipient
    cid = "S:self_encrypted-peer"
    confirm_target_cursor(agent, monkeypatch, cid)
    store.contacts.return_value = {"one": "Tadpole"}
    store.sessions.return_value = [{"id": cid, "name": "Tadpole"}]
    monkeypatch.setattr(agent, "_guard_recipient", True)
    monkeypatch.setattr(agent, "_recipient_ocr_enabled", False)
    monkeypatch.setattr(agent, "_recipient_heading", lambda: (1, b"heading"))
    monkeypatch.setattr(agent, "_recipient_search_field", MagicMock(
        side_effect=[(1, b"before"), (1, b"after"), (1, b"after"), None]))
    monkeypatch.setattr(agent, "_outbound_snapshot", MagicMock(side_effect=[{}, {"22": "response"}]))
    presses = MagicMock()
    monkeypatch.setattr(agent.win, "tap", presses, raising=False)

    def desktop_sender(_store, term, _body, *, expect_id, verify_db, log):
        assert term == "Tadpole" and expect_id == cid
        log("步骤0 前台就位")
        agent.win.tap("enter")
        log("步骤1 已回车进入会话")
        log("步骤3 输入框校验通过")
        agent.win.tap("enter")
        return {"ok": True, "conversation_id": expect_id}

    agent.core_send.send.side_effect = desktop_sender
    status, _, _ = agent._send_text(store, "Tadpole", cid, "response", route="auto", log_fn=MagicMock())
    assert status == "sent"
    assert presses.call_count == 2


def test_existing_search_frame_vetoes_body_and_stays_retryable_for_other_contacts(recipient, monkeypatch):
    agent, store, _ = recipient
    cid = "S:self_one"
    monkeypatch.setattr(agent, "_guard_recipient", True)
    monkeypatch.setattr(agent, "_recipient_binding_enabled", True)
    monkeypatch.setattr(agent, "_recipient_ocr_enabled", False)
    monkeypatch.setattr(agent.remote_cfg, "recipient_binding_account_active", lambda _: True)
    monkeypatch.setattr(agent.remote_cfg, "recipient_bindings", lambda _: {
        cid: {"status": "verified", "remark": "RCP8K6AXH"},
    })
    monkeypatch.setattr(agent, "_recipient_heading", lambda: None)
    monkeypatch.setattr(agent, "_recipient_search_field", MagicMock(
        side_effect=[(1, b"before"), (1, b"search"), (1, b"search"), (1, b"search")]))
    keyboard = MagicMock()
    monkeypatch.setattr(agent.win, "tap", keyboard.tap)
    monkeypatch.setattr(agent.win, "hotkey", keyboard.hotkey)

    def sender(_store, _term, _body, *, expect_id, verify_db, log):
        log("步骤0 前台就位")
        agent.win.hotkey("ctrl", "v")
        agent.win.tap("enter")
        log("步骤1 已回车进入会话")
        agent.win.hotkey("ctrl", "a")
        agent.win.tap("delete")
        agent.win.hotkey("ctrl", "v")
        log("步骤3 输入框校验通过")
        agent.win.tap("enter")
        return {"ok": True, "conversation_id": expect_id}

    agent.core_send.send.side_effect = sender
    events = MagicMock()
    monkeypatch.setattr(agent, "log", events)
    evidence = {}
    status, _, _ = agent._send_text(store, "Same", cid, "response", route="auto", log_fn=MagicMock(), evidence=evidence)
    assert status == "blocked" and evidence.get("unsent")
    assert any(event.kwargs.get("verification_stage") == "search_did_not_close" for event in events.call_args_list)
    keyboard.hotkey.assert_called_once_with("ctrl", "v")
    keyboard.tap.assert_called_once_with("enter")

def test_heading_change_before_send_blocks(recipient, monkeypatch):
    """粘贴正文前标题图变了，说明会话被切走，必须拦下。

    这是 OCR 关闭后仍然保留的核心保护：只比像素，不认字。
    """
    agent, store, _ = recipient
    monkeypatch.setattr(agent, "_guard_recipient", True)
    monkeypatch.setattr(agent, "_recipient_binding_enabled", False)
    monkeypatch.setattr(agent, "_recipient_ocr_enabled", False)
    monkeypatch.setattr(agent, "_recipient_heading", MagicMock(side_effect=[(1, b"heading-a"), (1, b"heading-b")]))
    monkeypatch.setattr(agent, "_outbound_snapshot", lambda *_: {})
    monkeypatch.setattr(agent.win, "tap", MagicMock(), raising=False)

    def desktop_sender(_store, _term, _body, *, expect_id, verify_db, log):
        log("步骤0 前台就位")
        agent.win.tap("enter")
        log("步骤1 已回车进入会话")
        log("步骤3 输入框校验通过")
        agent.win.tap("enter")
        return {"ok": True, "conversation_id": "S:self_one"}

    agent.core_send.send.side_effect = desktop_sender
    status, *_ = agent._send_text(store, "Same", "S:self_one", "response", route="auto", log_fn=MagicMock())
    assert status == "blocked"


def test_ocr_disabled_does_not_read_customer_name(recipient, monkeypatch):
    """OCR 关闭时不读标题文字：名称以本地库为准，读出别的字也不该拦。"""
    agent, store, _ = recipient
    monkeypatch.setattr(agent, "_guard_recipient", True)
    monkeypatch.setattr(agent, "_recipient_binding_enabled", False)
    monkeypatch.setattr(agent, "_recipient_ocr_enabled", False)
    monkeypatch.setattr(agent, "_recipient_heading", lambda: (1, b"heading"))
    reader = MagicMock(side_effect=AssertionError("OCR 不该被调用"))
    monkeypatch.setattr(agent, "_recognize_recipient_heading", reader)
    monkeypatch.setattr(agent, "_verified_recipient_heading", reader)
    monkeypatch.setattr(agent, "_outbound_snapshot", MagicMock(side_effect=[{}, {"22": "response"}]))
    monkeypatch.setattr(agent.win, "tap", MagicMock(), raising=False)

    def desktop_sender(_store, _term, _body, *, expect_id, verify_db, log):
        log("步骤0 前台就位")
        agent.win.tap("enter")
        log("步骤1 已回车进入会话")
        log("步骤3 输入框校验通过")
        agent.win.tap("enter")
        return {"ok": True, "conversation_id": "S:self_one"}

    agent.core_send.send.side_effect = desktop_sender
    status, *_ = agent._send_text(store, "Same", "S:self_one", "response", route="auto", log_fn=MagicMock())
    assert status == "sent"
    reader.assert_not_called()


def test_unreadable_heading_keeps_sending_and_leaves_placement_to_readback(recipient, monkeypatch):
    """标题读不出不等于进错会话。

    备注已经由本地库（内存密钥解密）确认全库唯一，搜索词也只在唯一时才返回；
    OCR 什么都没读出来时不该阻断，落点交给发送后回读 message.db 确认。
    """
    agent, store, _ = recipient
    monkeypatch.setattr(agent, "_guard_recipient", True)
    monkeypatch.setattr(agent, "_recipient_binding_enabled", False)
    monkeypatch.setattr(agent, "_recipient_heading", lambda: (1, b"heading"))
    monkeypatch.setattr(agent, "_recognize_recipient_heading", lambda *_: "")
    monkeypatch.setattr(agent, "_outbound_snapshot", MagicMock(side_effect=[{}, {"22": "response"}]))
    monkeypatch.setattr(agent.win, "tap", MagicMock(), raising=False)
    calls = []
    def fake_log(msg, **kw):
        calls.append(kw)
        print("LOG:", msg, kw)
    monkeypatch.setattr(agent, "log", fake_log)

    def desktop_sender(_store, _term, _body, *, expect_id, verify_db, log):
        assert _term == "RCP8K6AXH"
        log("步骤0 前台就位")
        agent.win.tap("enter")
        log("步骤1 已回车进入会话")
        log("步骤3 输入框校验通过")
        agent.win.tap("enter")
        return {"ok": True, "conversation_id": "S:self_one"}

    agent.core_send.send.side_effect = desktop_sender
    status, *_ = agent._send_text(store, "Same", "S:self_one", "response", route="auto", log_fn=MagicMock())
    assert status == "sent"
    # 认字结果一律丢弃：既不出 verdict，也不产生 heading_* 拦截事件。
    assert not [kw for kw in calls if kw.get("verdict")]
    assert not [kw for kw in calls
                if str(kw.get("verification_stage") or "").startswith("heading")]


@pytest.mark.parametrize(("name", "primary", "suffix", "competitor", "verified"), [
    ("山河如画🌈", "山河如画", True, "", True),
    ("山河如画🌈", "山河如画", False, "", False),
    ("山河如画🌈", "山河", True, "", False),
    ("山河如画🌈", "山河如画", True, "山河如画", False),
    ("山河如画🌈", "山河如画", True, "山河如画🌈\ufe0f", False),
    ("山河如画🌈", "山河如画", True, "山河\u200b如画🌈", False),
    ("山河如画🌈", "山河如画", True, "山河\ufe0f如画🌈", False),
    ("山河如画🌈", "山河如画", True, "山河🌤如画🌈", False),
    ("山河如画", "山河如画", True, "", False),
])
def test_recipient_verification_requires_full_text_and_rendered_rainbow_suffix(
    recipient, monkeypatch, name, primary, suffix, competitor, verified,
):
    agent, store, _ = recipient
    store.contacts.return_value = {"one": name, "two": competitor}
    raster, _ = title_raster("dot")
    monkeypatch.setattr(agent, "_recognize_recipient_heading", lambda *_: primary)
    monkeypatch.setattr(agent, "_read_native_title_words", lambda *_: (primary, []))
    heading = (1, b"mono", b"gray", raster, suffix)
    assert agent._verified_recipient_heading(heading, name, store, "self", "S:self_one") is verified

@pytest.mark.parametrize(("foreground", "frames", "outcome", "stage"), [
    ("weWorkSelectUser", [(1, b"stale")], "blocked", "recipient_picker_open"),
    # 2026-12-08：截不到标题不再阻断（认字路线废弃），只在日志里留 debug。
    ("WeWorkWindow", [None], "sent", ""),
    ("WeWorkWindow", [(1, b"target"), (1, b"changed")], "blocked", "changed_after_heading"),
])
def test_search_enter_requires_chat_before_body(recipient, monkeypatch, foreground, frames, outcome, stage):
    agent, store, path = recipient
    with sqlite3.connect(path) as db:
        db.execute("UPDATE external_user_relation_v3 SET real_remarks=''")
    name = "小林🌈"
    cid = "S:self_one"
    store.contacts.return_value = {"one": name, "two": "Other"}
    monkeypatch.setattr(agent, "_guard_recipient", True)
    monkeypatch.setattr(agent, "_recipient_ocr_enabled", False)
    current_window = "WeWorkWindow"
    monkeypatch.setattr(agent, "_foreground_sample", lambda: {"foreground_pid": 8, "window_class": current_window})
    monkeypatch.setattr(agent, "_recipient_heading", MagicMock(side_effect=frames))
    monkeypatch.setattr(agent, "_recognize_recipient_heading", lambda *_: name)
    monkeypatch.setattr(agent, "_recipient_search_field", MagicMock(side_effect=[(1, b"before"), (1, b"after"), (1, b"after"), None]))
    monkeypatch.setattr(agent, "_outbound_snapshot", MagicMock(side_effect=[{}, {"22": "response"}]))
    keyboard = MagicMock()
    monkeypatch.setattr(agent.win, "tap", keyboard.tap, raising=False)
    monkeypatch.setattr(agent.win, "hotkey", keyboard.hotkey, raising=False)
    events = MagicMock()
    monkeypatch.setattr(agent, "log", events)

    def sender(_store, term, _text, *, expect_id, verify_db, log):
        nonlocal current_window
        assert term == "小林" and expect_id == cid
        log("步骤0 前台就位")
        agent.win.hotkey("ctrl", "v")
        agent.win.tap("enter")
        current_window = foreground
        log("步骤1 已回车进入会话")
        agent.win.hotkey("ctrl", "v")
        log("步骤3 输入框校验通过")
        agent.win.tap("enter")
        return {"ok": True, "conversation_id": cid}

    agent.core_send.send.side_effect = sender
    assert agent._send_text(store, name, cid, "response", route="opening", log_fn=MagicMock())[0] == outcome
    if outcome == "sent":
        assert keyboard.hotkey.call_count == 2
        assert keyboard.tap.call_count == 2
    else:
        keyboard.hotkey.assert_called_once_with("ctrl", "v")
        keyboard.tap.assert_called_once_with("enter")
        assert any(event.kwargs.get("verification_stage") == stage for event in events.call_args_list)


@pytest.mark.parametrize(("next_frame", "window_changed", "outcome", "detail"), [
    ((1, b"target"), False, "ready", "已核对企微会话和输入框"),
    # 2026-12-08：标题读成别人 / 读不出，都不再阻断位置卡。认字路线已废弃
    # （docs/收件人核验-OCR路线废弃-20261208.md），只剩「窗口有没有换」这条判据。
    ((1, b"other"), False, "ready", "已核对企微会话和输入框"),
    (None, False, "ready", "已核对企微会话和输入框"),
    ((2, b"target"), True, "blocked", "企微窗口在核对期间变化，位置卡未发送"),
])
def test_manual_location_only_requires_the_same_window(
    recipient, monkeypatch, next_frame, window_changed, outcome, detail,
):
    agent, store, _ = recipient
    cid = "S:self_one"
    name = "RCP8K6AXH"
    window = MagicMock(return_value=1)
    monkeypatch.setattr(agent.win.win32gui, "GetForegroundWindow", window)
    frames = iter([None])
    read_heading = MagicMock(side_effect=lambda: next(frames, next_frame))
    monkeypatch.setattr(agent, "_recipient_heading", read_heading)
    verified = MagicMock(side_effect=lambda heading, *_: heading == (1, b"target"))
    monkeypatch.setattr(agent, "_verified_recipient_heading", verified)
    monkeypatch.setattr(agent, "_recipient_ocr_enabled", False)
    monkeypatch.setattr(agent, "_foreground_sample", lambda: {"foreground_pid": 8, "window_class": "WeWorkWindow"})
    monkeypatch.setattr(agent, "_recipient_search_field", MagicMock(side_effect=[(1, b"before"), (1, b"after"), (1, b"after"), None]))
    keyboard = MagicMock()
    monkeypatch.setattr(agent.win, "tap", keyboard.tap)
    monkeypatch.setattr(agent.win, "hotkey", keyboard.hotkey)

    def wait(_):
        if window_changed:
            window.return_value = 2

    monkeypatch.setattr(agent.time, "sleep", wait)
    prepared = MagicMock()

    def sender(_store, term, _body, *, expect_id, dry, verify_db, log):
        assert term == name and expect_id == cid
        log("步骤0 前台就位")
        agent.win.hotkey("ctrl", "v")
        agent.win.tap("enter")
        log("步骤1 已回车进入会话")
        prepared()
        log("步骤2 已清空输入框残留")

    agent.core_send.send.side_effect = sender
    status, receipt, _ = agent._send_text(
        store, name, cid, "", route="manual_attachment", log_fn=MagicMock(),
        open_only=True, prepare_draft=True, retry_missing_heading=True, authorize=lambda: True,
    )
    assert (status, receipt) == (outcome, detail)
    assert prepared.call_count == int(outcome == "ready")
    # 认字函数一次都不该被调用：标题识别已不参与任何判定。
    assert verified.call_count == 0
    if window_changed:
        read_heading.assert_called_once()
    if next_frame is None:
        assert read_heading.call_count == 6
    keyboard.hotkey.assert_called_once_with("ctrl", "v")
    keyboard.tap.assert_called_once_with("enter")


@pytest.mark.parametrize("header", ["chat", "no_badge", "no_divider", "ambiguous_divider"])
def test_heading_capture_uses_the_chat_pane_in_a_narrow_window(recipient, monkeypatch, header):
    agent, _, _ = recipient
    width, height = 1024, 650
    pixels = bytearray(bytes((250, 247, 245, 255)) * width * height)

    def rect(left, top, right, bottom, rgb):
        row = bytes((*reversed(rgb), 255)) * (right - left)
        for y in range(top, bottom):
            start = (y * width + left) * 4
            pixels[start:start + len(row)] = row

    rect(0, 0, 399, 100, (240, 243, 247))
    if header != "no_divider":
        rect(399, 0, 400, 100, (223, 225, 226))
    if header == "ambiguous_divider":
        rect(300, 0, 301, 100, (223, 225, 226))
        rect(301, 0, 307, 100, (245, 247, 250))
    rect(226, 32, 237, 43, (24, 24, 24))
    rect(360, 32, 373, 45, (24, 24, 24))
    rect(417, 31, 449, 47, (24, 24, 24))
    if header != "no_badge":
        rect(457, 33, 489, 43, (90, 172, 100))
    monkeypatch.setattr(agent.win, "find_window", lambda: {"hwnd": 1, "visible": True})
    monkeypatch.setattr(agent.win.win32gui, "GetForegroundWindow", lambda: 1)
    monkeypatch.setitem(sys.modules, "screenshot", SimpleNamespace(
        grab=lambda *_args, **_kwargs: (width, height, pixels),
        encode_png=lambda w, h, _pixels: (w, h),
    ))
    result = agent._recipient_heading()
    if header == "chat":
        assert result is not None
        assert result[3][:2] == (64, 48)
    else:
        assert result is None


@pytest.mark.parametrize("nickname", [
    ":  )", "小 林!", "名字！", "☀️", "🌈", "👩‍💻", "小\u200b林", "\u3164", "😔 梦醒时分 °",
])
def test_special_nickname_preserves_original_search_term_and_prefers_verified_remark(recipient, nickname):
    agent, store, path = recipient
    cid = "S:self_one"
    store.contacts.return_value = {"one": nickname, "two": "Other"}
    assert agent._local_recipient_term(store, cid) == "RCP8K6AXH"
    with sqlite3.connect(path) as db:
        db.execute("UPDATE external_user_relation_v3 SET real_remarks=''")
    assert agent._local_recipient_term(store, cid) == nickname


@pytest.mark.parametrize(("nickname", "competitor"), [
    (":  )", ":)"), ("小 林!", "小林！"), ("小\u200b林", "小林"),
    ("☀️", "☀"), ("👩‍💻", "👩💻"), ("😀", "😄"),
])
def test_contact_search_accounts_for_visually_equivalent_aliases(recipient, nickname, competitor):
    """2026-12-15：视觉等价别名不再判冲突，`_local_recipient_term` 原样返回昵称。"""
    agent, store, path = recipient
    cid = "S:self_one"
    store.contacts.return_value = {"one": nickname, "two": competitor}
    with sqlite3.connect(path) as db:
        db.execute("UPDATE external_user_relation_v3 SET real_remarks=''")
    assert agent._local_recipient_term(store, cid) == nickname


@pytest.mark.parametrize("confirmed", [True, False])
def test_recipient_picker_awaits_the_main_window_without_extra_input(recipient, monkeypatch, confirmed):
    agent, store, _ = recipient
    cid = "S:self_one"
    main = {"foreground_pid": 8, "window_class": "WeWorkWindow"}
    picker = {"foreground_pid": 8, "window_class": "weWorkSelectUser"}
    foreground = main
    monkeypatch.setattr(agent, "_foreground_sample", lambda: foreground)
    monkeypatch.setattr(agent, "_guard_recipient", True)
    monkeypatch.setattr(agent, "_recipient_ocr_enabled", False)
    monkeypatch.setattr(agent, "_recipient_heading", lambda: (1, b"remark") if foreground == main else None)
    monkeypatch.setattr(agent, "_recognize_recipient_heading", lambda *_: "RCP8K6AXH")
    monkeypatch.setattr(agent, "_recipient_search_field", MagicMock(side_effect=[(1, b"before"), (1, b"after"), (1, b"after"), None]))
    monkeypatch.setattr(agent, "_outbound_snapshot", MagicMock(side_effect=[{}, {"22": "response"}]))
    keyboard = MagicMock()
    monkeypatch.setattr(agent.win, "tap", keyboard.tap, raising=False)
    monkeypatch.setattr(agent.win, "hotkey", keyboard.hotkey, raising=False)
    def during_wait(_):
        nonlocal foreground
        if confirmed:
            foreground = main
    monkeypatch.setattr(agent.time, "sleep", during_wait)

    def sender(_store, term, _body, *, expect_id, verify_db, log):
        nonlocal foreground
        assert term == "RCP8K6AXH"
        log("步骤0 前台就位")
        agent.win.hotkey("ctrl", "v")
        agent.win.tap("enter")
        foreground = picker
        log("步骤1 已回车进入会话")
        agent.win.hotkey("ctrl", "v")
        log("步骤3 输入框校验通过")
        agent.win.tap("enter")
        return {"ok": True, "conversation_id": expect_id}

    agent.core_send.send.side_effect = sender
    result = agent._send_text(store, ":  )", cid, "response", route="opening", log_fn=MagicMock())
    assert result[0] == ("sent" if confirmed else "blocked")
    assert keyboard.hotkey.call_count == keyboard.tap.call_count == (2 if confirmed else 1)


@pytest.mark.parametrize("opens_at", ["before_paste", "paste", "enter"])
def test_picker_never_allows_more_input_and_does_not_retry_same_search_after_restart(
        recipient, monkeypatch, tmp_path, opens_at):
    agent, store, contacts = recipient
    db = tmp_path / "reply_log.db"
    monkeypatch.setattr(agent, "rlog", load_reply_store(db))
    monkeypatch.setattr(agent, "_recipient_ocr_enabled", False)
    monkeypatch.setattr(agent.time, "sleep", lambda _: None)
    main = {"foreground_pid": 8, "window_class": "WeWorkWindow"}
    picker = {"foreground_pid": 8, "window_class": "WeWorkSelectUser"}
    foreground = main
    monkeypatch.setattr(agent, "_foreground_sample", lambda: foreground)
    monkeypatch.setattr(agent, "_recipient_search_field", lambda: None)
    keyboard = MagicMock()
    agent.win.tap = keyboard.tap
    agent.win.hotkey = keyboard.hotkey
    attempted = []
    sent = {}
    monkeypatch.setattr(agent, "_outbound_snapshot", lambda _store, cid, **_: sent.get(cid, {}).copy())

    def sender(_store, term, body, *, expect_id, verify_db, log):
        nonlocal foreground
        attempted.append(term)
        log("步骤0 前台就位")
        triggers = term == "RCP8K6AXH" and len(attempted) == 1
        if triggers and opens_at == "before_paste":
            foreground = picker
        agent.win.hotkey("ctrl", "v")
        if triggers and opens_at == "paste":
            foreground = picker
        agent.win.tap("enter")
        if triggers and opens_at == "enter":
            foreground = picker
        log("步骤1 已回车进入会话")
        assert not triggers, "the sender passed through to the composer while the picker was open"
        log("步骤2 已清空输入框残留")
        agent.win.hotkey("ctrl", "v")
        log("步骤3 输入框校验通过")
        agent.win.tap("enter")
        log("步骤4 已回车发送")
        sent[expect_id] = {"7": body}
        return {"ok": True, "conversation_id": expect_id, "detail": "已发送并回读确认"}

    agent.core_send.send.side_effect = sender
    send = lambda cid: agent._send_text(store, "Same", cid, "response", route="auto", log_fn=MagicMock())
    first = send("S:self_one")
    assert first[0] == "blocked"
    assert keyboard.tap.call_count == (1 if opens_at == "enter" else 0)
    assert keyboard.hotkey.call_count == (0 if opens_at == "before_paste" else 1)
    assert sent == {}

    with sqlite3.connect(contacts) as conn:
        conn.execute("UPDATE external_user_relation_v3 SET real_remarks='RCP7N3PAQ' WHERE user_id='two'")
    assert send("S:self_two") == ("blocked", agent._RECIPIENT_PICKER_BLOCKED, "")

    foreground = main
    monkeypatch.setattr(agent, "rlog", load_reply_store(db))
    assert send("S:self_two")[2] == "S:self_two:7"
    retry = send("S:self_one")
    if opens_at == "before_paste":
        assert first[1] == agent._RECIPIENT_PICKER_BLOCKED
        assert retry[2] == "S:self_one:7"
        return
    assert retry[0] == "blocked"
    assert attempted.count("RCP8K6AXH") == 1

    with sqlite3.connect(contacts) as conn:
        conn.execute("UPDATE external_user_relation_v3 SET real_remarks='RCP9B8CQY' WHERE user_id='one'")
    assert send("S:self_one")[2] == "S:self_one:7"


@pytest.mark.parametrize("readback, quarantined, route, stamp_kind", [
    ({"S:self_two:17": "interview detail"}, True, "manual", "next-second"),
    ({"S:self_two:17": "interview detail"}, True, "manual", "fresh-ms"),
    ({"S:self_two:17": "interview detail"}, True, "opening", "next-second"),
    ({"S:self_two:17": "interview detail"}, True, "opening", "fresh-ms"),
    ({"S:self_two:17": "interview detail", "18": "interview detail"}, False, "manual", "next-second"),
    ({"S:one_self:17": "interview detail"}, False, "manual", "next-second"),
    ({"S:self_two:17": "interview detail"}, False, "manual", "old-ms"),
    ({"S:self_two:17": "interview detail"}, False, "manual", "equal-ms"),
    ({"S:self_two:17": "interview detail"}, False, "manual", "same-second"),
    ({"S:self_two:9": "interview detail"}, False, "manual", "next-second"),  # Present before Enter.
    (None, False, "manual", "same-second"),
])
def test_wrong_chat_readback_isolates_only_the_proven_search_after_restart(
        recipient, monkeypatch, tmp_path, readback, quarantined, route, stamp_kind):
    agent, store, contacts = recipient
    db = tmp_path / "reply-log.db"
    monkeypatch.setattr(agent, "rlog", load_reply_store(db))
    monkeypatch.setattr(agent, "_recipient_ocr_enabled", False)
    monkeypatch.setattr(agent, "_foreground_sample", lambda: {"foreground_pid": 8, "window_class": "WeWorkWindow"})
    monkeypatch.setattr(agent, "_recipient_heading", lambda: None)
    second = int(time.time())
    dispatch_time = second + 0.5
    clock = [dispatch_time]
    monkeypatch.setattr(agent, "time", SimpleNamespace(time=lambda: clock[0], sleep=lambda _: None))
    with sqlite3.connect(contacts) as conn:
        conn.execute("UPDATE external_user_relation_v3 SET real_remarks='RCP7N3PAQ' WHERE user_id='two'")
        conn.execute("CREATE TABLE message_table(message_id INTEGER PRIMARY KEY, conversation_id, "
                     "sender_id, send_time, content_type, content)")
        if readback and "S:self_two:9" in readback:
            conn.execute("INSERT INTO message_table VALUES (9,'S:self_two','self',?,2,'interview detail')",
                         (second,))
    first_cid = "S:self_one"
    observed = "S:one_self" if readback and "S:one_self:17" in readback else "S:self_two"
    dispatched = []

    def sender(_store, term, body, *, expect_id, log, **_):
        log("步骤0 前台就位")
        agent.win.tap("enter")
        log("步骤1 已回车进入会话")
        agent.win.hotkey("ctrl", "v")
        log("步骤3 输入框校验通过")
        agent.win.tap("enter")
        log("步骤4 已回车发送")
        dispatched.append((expect_id, term))
        if len(dispatched) == 1:
            clock[0] = second + 1.2
            stamp = {"next-second": second + 1, "fresh-ms": second * 1000 + 700,
                     "old-ms": second * 1000 + 400, "equal-ms": second * 1000 + 500,
                     "same-second": second}[stamp_kind]
            with sqlite3.connect(contacts) as conn:
                for key, text in (readback or {}).items():
                    actual, _, msg_id = key.rpartition(":")
                    conn.execute("INSERT OR IGNORE INTO message_table VALUES (?,?, 'self',?,2,?)",
                                 (int(msg_id), actual or expect_id, stamp, text))
            if route == "opening":
                return {"ok": True, "conversation_id": ""}
            return {"ok": False, "conversation_id": observed}
        with sqlite3.connect(contacts) as conn:
            conn.execute("INSERT INTO message_table VALUES (?,?, 'self',?,2,?)",
                         (20 + len(dispatched), expect_id, int(dispatch_time), body))
        return {"ok": True, "conversation_id": expect_id}

    agent.core_send.send.side_effect = sender

    def send(cid, send_route):
        return agent._send_text(store, "Same", cid, "interview detail", route=send_route, log_fn=MagicMock())

    assert send(first_cid, route)[0] == "unknown"
    monkeypatch.setattr(agent, "rlog", load_reply_store(db))
    assert send("S:one_self", "auto")[0] == ("blocked" if quarantined else "sent")
    assert len(dispatched) == (1 if quarantined else 2)
    assert send("S:self_two", "auto")[0] == "sent"
    with sqlite3.connect(contacts) as conn:
        conn.execute("UPDATE external_user_relation_v3 SET real_remarks='RCP9B8CQY' WHERE user_id='one'")
    assert send(first_cid, "auto")[0] == "sent"


@pytest.mark.parametrize(("name", "term", "heading", "recognized"), [
    ("小林！", "小林", (1, b"title"), "小林"),
    ("小林！", "小林", (1, b"title"), "Other"),
    ("小 林！", "小 林！", None, ""),
    ("小林🌈", "小林", (1, b"title"), "小林"),
    ("小林🌈", "小林", None, ""),
])
def test_title_reading_never_blocks_a_searchable_special_nickname(recipient, monkeypatch, name, term, heading, recognized):
    """核验开着时，特殊昵称也不会因为标题认不出/认错而被拦。

    这是 2026-12-08 工厂 8 个会话零回复的直接原因：`🐰`、`🍇`、`C`、
    `留多金💰`、`猛踹瘸子那条好腿.`、`0℃`、`ㅤ狂奔的蜗牛` 在
    `verify_direct_chat_heading` 开着时全部 heading_capture /
    heading_identity_unverified 拦死，客户 15:48 说的话 15:49 被整轮跳过。
    见 docs/收件人核验-OCR路线废弃-20261208.md。
    """
    agent, store, path = recipient
    cid = "S:self_one"
    with sqlite3.connect(path) as db:
        db.execute("UPDATE external_user_relation_v3 SET real_remarks=''")
    store.contacts.return_value = {"one": name, "two": "Other"}
    monkeypatch.setattr(agent, "_guard_recipient", True)
    monkeypatch.setattr(agent, "_recipient_binding_enabled", False)
    monkeypatch.setattr(agent, "_recipient_ocr_enabled", False)
    monkeypatch.setattr(agent, "_recipient_heading", lambda: heading)
    monkeypatch.setattr(agent, "_recognize_recipient_heading", lambda *_: recognized)
    monkeypatch.setattr(agent, "_recipient_search_field", MagicMock(
        side_effect=[(1, b"before"), (1, b"after"), (1, b"after"), None]))
    monkeypatch.setattr(agent, "_outbound_snapshot", MagicMock(side_effect=[{}, {"22": "response"}]))
    keyboard = MagicMock()
    monkeypatch.setattr(agent.win, "tap", keyboard.tap, raising=False)
    monkeypatch.setattr(agent.win, "hotkey", keyboard.hotkey, raising=False)

    def sender(_store, search_term, _body, *, expect_id, verify_db, log):
        assert search_term == term
        log("步骤0 前台就位")
        agent.win.hotkey("ctrl", "v")
        agent.win.tap("enter")
        log("步骤1 已回车进入会话")
        agent.win.hotkey("ctrl", "v")
        log("步骤3 输入框校验通过")
        agent.win.tap("enter")
        return {"ok": True, "conversation_id": expect_id}

    agent.core_send.send.side_effect = sender
    result = agent._send_text(store, name, cid, "response", route="auto", log_fn=MagicMock())
    assert result[0] == "sent"
    assert keyboard.tap.call_count == 2
    assert keyboard.hotkey.call_count == 2


def test_recipient_ocr_config_is_an_optional_boolean(recipient, tmp_path):
    from argparse import Namespace

    agent, _, _ = recipient
    config = tmp_path / "config.json"
    config.write_text('{"verify_recipient_ocr": true}', encoding="utf-8")
    assert agent.load_config(Namespace(), config)["verify_recipient_ocr"] is True
    config.write_text('{"verify_recipient_ocr": "true"}', encoding="utf-8")
    with pytest.raises(ValueError, match="verify_recipient_ocr"):
        agent.load_config(Namespace(), config)


@pytest.mark.parametrize(("nickname", "search", "search_remains", "outcome"), [
    ("\u3164", "", False, "blocked"),
    # A unique emoji alone cannot prove that search opened the chat.
    ("\U0001F347", "\U0001F347", False, "blocked"),
    ("阿明（临时）", "阿明", False, "sent"),
    ("Evans_峰", "Evans", False, "sent"),
    ("阿明（临时）", "阿明", True, "blocked"),
])
def test_special_nickname_checks_search_without_title_guard(recipient, monkeypatch, nickname, search, search_remains, outcome):
    agent, store, path = recipient
    cid = "S:self_one"
    store.contacts.return_value["one"] = nickname
    with sqlite3.connect(path) as db:
        db.execute("UPDATE external_user_relation_v3 SET real_remarks=''")
    monkeypatch.setattr(agent, "_guard_recipient", False)
    monkeypatch.setattr(agent, "_recipient_binding_enabled", False)
    monkeypatch.setattr(agent, "_recipient_ocr_enabled", False)
    heading = MagicMock()
    monkeypatch.setattr(agent, "_recipient_heading", heading)
    monkeypatch.setattr(agent, "_recipient_search_field", MagicMock(side_effect=[
        (1, b"before"), (1, b"after"), (1, b"after"), (1, b"after") if search_remains else None,
    ]))
    monkeypatch.setattr(agent, "_outbound_snapshot", MagicMock(side_effect=[{}, {"22": "response"}]))
    taps = MagicMock()
    monkeypatch.setattr(agent.win, "tap", taps, raising=False)

    def desktop_sender(_store, term, _body, *, expect_id, verify_db, log):
        assert term == search
        log("步骤0 前台就位")
        agent.win.tap("enter")
        log("步骤1 已回车进入会话")
        log("步骤3 输入框校验通过")
        agent.win.tap("enter")
        return {"ok": True, "conversation_id": expect_id}

    agent.core_send.send.side_effect = desktop_sender
    result = agent._send_text(store, nickname, cid, "response", route="auto", log_fn=MagicMock())
    assert result[0] == outcome
    heading.assert_not_called()
    assert taps.call_count == (2 if outcome == "sent" else int(search_remains))


def test_known_contact_never_consults_the_session_table(recipient, monkeypatch):
    """正常会话（peer 就在联系人表里）不该去翻 session.db。"""
    agent, store, _ = recipient
    cid = "S:self_one"
    store.sessions.return_value = [{"id": cid, "name": "别处的名字"}]
    assert agent._local_recipient_term(store, cid) == "RCP8K6AXH"
    assert agent._conversation_peer_name(store, cid) == ""
    assert store.sessions.call_count == 0


def test_encrypted_peer_id_falls_back_to_the_session_name(recipient, monkeypatch):
    """加密 peer id 的会话，用 session.db 里的显示名当搜索词。

    2026-12-08：企微新版本给部分外部联系人的 userid 是加密串
    （`S:1688855456869329_ozynqs...`）。`store.contacts()` 按这个串查不到人，
    `_local_recipient_term()` 返回空串，开场在 `_sequence_block_reason()` 就被
    `_RECIPIENT_BLOCKED` 拦掉——线上 84 条 `contact-added:` 队列条目全卡在这里，
    表现是「加了好友、欢迎语一条没发、企微里看得见这个人、平台上什么都没有」。
    这些会话在 session.db 里是有名字的，取来当搜索词即可。
    """
    agent, store, _ = recipient
    cid = "S:self_ozynqsh9YSOJhnaPn5B48aR181M4"
    store.contacts.return_value = {"one": "Same", "two": "Same"}
    store.sessions.return_value = [{"id": cid, "name": "Tadpole"}]
    monkeypatch.setattr(agent, "_guard_recipient", True)
    monkeypatch.setattr(agent, "_recipient_binding_enabled", False)
    monkeypatch.setattr(agent, "_recipient_ocr_enabled", False)
    monkeypatch.setattr(agent, "_recipient_heading", lambda: (1, b"heading"))
    monkeypatch.setattr(agent, "_recipient_search_field", MagicMock(
        side_effect=[(1, b"before"), (1, b"after"), (1, b"after"), None]))
    monkeypatch.setattr(agent, "_outbound_snapshot", MagicMock(side_effect=[{}, {"22": "response"}]))
    monkeypatch.setattr(agent, "_reply_source_identity", lambda: ("provider", 7))
    taps = MagicMock()
    monkeypatch.setattr(agent.win, "tap", taps, raising=False)

    def desktop_sender(_store, term, _body, *, expect_id, verify_db, log):
        assert term == "Tadpole" and expect_id == cid
        log("步骤0 前台就位")
        agent.win.tap("enter")
        log("步骤1 已回车进入会话")
        log("步骤3 输入框校验通过")
        agent.win.tap("enter")
        return {"ok": True, "conversation_id": expect_id}

    agent.core_send.send.side_effect = desktop_sender

    assert agent._local_recipient_term(store, cid) == ""
    assert agent._conversation_peer_name(store, cid) == "Tadpole"
    assert agent._sequence_block_reason(cid, {}, ("provider", 7), store, "Tadpole") == ""
    assert agent._send_text(store, "Tadpole", cid, "response", route="opening",
                            log_fn=MagicMock())[0] == "sent"
    assert taps.call_count == 2


def test_known_contact_never_consults_the_session_table(recipient, monkeypatch):
    """正常会话（peer 就在联系人表里）不该去翻 session.db。"""
    agent, store, _ = recipient
    cid = "S:self_one"
    store.sessions.return_value = [{"id": cid, "name": "别处的名字"}]
    assert agent._local_recipient_term(store, cid) == "RCP8K6AXH"
    assert agent._conversation_peer_name(store, cid) == ""
    assert store.sessions.call_count == 0


def test_recontact_route_uses_the_session_name_for_an_encrypted_peer(recipient, monkeypatch):
    """复聊文本（require_recipient=True）也要吃 session.db 兜底。

    2026-12-08 的缺口：`_send_text` 只把兜底接在 `elif guard:` 分支上，
    `elif require_recipient:` 仍然裸调 `_resolve_recipient`。加密 peer id 在那条
    分支里必然拿到空串 → blocked，表现是「开场能发、复聊一条发不出去」。
    """
    agent, store, _ = recipient
    cid = "S:self_ozynqsh9YSOJhnaPn5B48aR181M4"
    store.sessions.return_value = [{"id": cid, "name": "Tadpole"}]
    monkeypatch.setattr(agent, "_guard_recipient", True)
    monkeypatch.setattr(agent, "_recipient_binding_enabled", False)
    monkeypatch.setattr(agent, "_recipient_ocr_enabled", False)
    monkeypatch.setattr(agent, "_recipient_heading", lambda: (1, b"heading"))
    monkeypatch.setattr(agent, "_recipient_search_field", MagicMock(
        side_effect=[(1, b"before"), (1, b"after"), (1, b"after"), None]))
    monkeypatch.setattr(agent, "_outbound_snapshot", MagicMock(side_effect=[{}, {"22": "response"}]))
    monkeypatch.setattr(agent, "_reply_source_identity", lambda: ("provider", 7))
    monkeypatch.setattr(agent.win, "tap", MagicMock(), raising=False)

    def desktop_sender(_store, term, _body, *, expect_id, verify_db, log):
        assert term == "Tadpole" and expect_id == cid
        log("步骤0 前台就位")
        agent.win.tap("enter")
        log("步骤1 已回车进入会话")
        log("步骤3 输入框校验通过")
        agent.win.tap("enter")
        return {"ok": True, "conversation_id": expect_id}

    agent.core_send.send.side_effect = desktop_sender
    # 解析层面先确认兜底生效：不兜底时 _resolve_recipient 给的是空串。
    assert agent._resolve_recipient(store, cid, None)[0] == ""
    assert agent._send_text(store, "Tadpole", cid, "response", route="recontact",
                            require_recipient=True, log_fn=MagicMock())[0] == "sent"


def test_recontact_route_uses_the_session_name_for_an_encrypted_peer(recipient, monkeypatch):
    """复聊文本（require_recipient=True）也要吃 session.db 兜底。

    2026-12-08 的缺口：`_send_text` 只把兜底接在 `elif guard:` 分支上，
    `elif require_recipient:` 仍然裸调 `_resolve_recipient`。加密 peer id 在那条
    分支里必然拿到空串 → blocked，表现是「开场能发、复聊一条发不出去」。
    """
    agent, store, _ = recipient
    cid = "S:self_ozynqsh9YSOJhnaPn5B48aR181M4"
    store.sessions.return_value = [{"id": cid, "name": "Tadpole"}]
    monkeypatch.setattr(agent, "_guard_recipient", True)
    monkeypatch.setattr(agent, "_recipient_binding_enabled", False)
    monkeypatch.setattr(agent, "_recipient_ocr_enabled", False)
    monkeypatch.setattr(agent, "_recipient_heading", lambda: (1, b"heading"))
    monkeypatch.setattr(agent, "_recipient_search_field", MagicMock(
        side_effect=[(1, b"before"), (1, b"after"), (1, b"after"), None]))
    monkeypatch.setattr(agent, "_outbound_snapshot", MagicMock(side_effect=[{}, {"22": "response"}]))
    monkeypatch.setattr(agent, "_reply_source_identity", lambda: ("provider", 7))
    monkeypatch.setattr(agent.win, "tap", MagicMock(), raising=False)

    def desktop_sender(_store, term, _body, *, expect_id, verify_db, log):
        assert term == "Tadpole" and expect_id == cid
        log("步骤0 前台就位")
        agent.win.tap("enter")
        log("步骤1 已回车进入会话")
        log("步骤3 输入框校验通过")
        agent.win.tap("enter")
        return {"ok": True, "conversation_id": expect_id}

    agent.core_send.send.side_effect = desktop_sender
    # 解析层面先确认兜底生效：不兜底时 _resolve_recipient 给的是空串。
    assert agent._resolve_recipient(store, cid, None)[0] == ""
    assert agent._send_text(store, "Tadpole", cid, "response", route="recontact",
                            require_recipient=True, log_fn=MagicMock())[0] == "sent"
