"""同名或搜索词重叠允许查询，发送前需核对目标会话。"""

import sqlite3

import pytest
from unittest.mock import MagicMock

from tests.agent_loader import load_autopilot


@pytest.fixture
def search(tmp_path):
    agent = load_autopilot()
    path = tmp_path / "user.db"
    with sqlite3.connect(path) as db:
        db.execute("CREATE TABLE external_user_relation_v3(user_id, real_remarks, remarks)")
        db.execute("CREATE TABLE user_table(id, name)")
    store = MagicMock()
    store.self_id.return_value = "self"
    store._conn.side_effect = lambda _: sqlite3.connect(path)
    store.sessions.return_value = []
    return agent, store, path


def term(agent, store, peer: str, contacts: dict[str, str], *, allow_short: bool = True) -> str:
    store.contacts.return_value = contacts
    return agent._recipient_search_term(store, peer, contacts.get(peer, ""), allow_short=allow_short)


def set_wecom_contacts(path, rows):
    with sqlite3.connect(path) as db:
        db.execute("DELETE FROM user_table")
        db.executemany("INSERT INTO user_table VALUES (?,?)", rows)


def test_single_chinese_character_is_searchable(search):
    agent, store, _ = search
    assert term(agent, store, "one", {"one": "青"}) == "青"


@pytest.mark.parametrize("route", ["reply_card_recovery", "opening_card_recovery", "manual_attachment"])
@pytest.mark.parametrize("name,other,allowed", [
    ("離", "其他", False), ("🐴", "其他", False), ("青", "青冥", False),
    ("小离", "其他", True), ("张先生", "另一位", True),
    ("¯", "其他", False), ("9", "9", False), ("小刘", "小刘", False),
])
def test_verified_recovery_uses_the_same_unique_search_as_the_original_reply(search, route, name, other, allowed):
    agent, store, _ = search
    store.contacts.return_value = {"one": name, "two": other}
    opening = route != "manual_attachment"
    agent._send_text(store, name, "S:self_one", "" if opening else "回复", route=route,
                     log_fn=MagicMock(), require_recipient=True, open_only=opening,
                     authorize=lambda: True, recovery_term=name if route == "opening_card_recovery" else "")
    if allowed:
        agent.core_send.send.assert_called_once()
        assert agent.core_send.send.call_args.args[1] == name
        assert agent.core_send.send.call_args.kwargs["expect_id"] == "S:self_one"
    else:
        agent.core_send.send.assert_not_called()


def test_emoji_only_nickname_is_searchable(search):
    agent, store, _ = search
    assert term(agent, store, "one", {"one": "🐴"}) == "🐴"
    assert term(agent, store, "two", {"two": "🐟"}) == "🐟"


def test_punctuation_only_nickname_is_not_searched(search):
    """2026-12-15 现场：纯标点「¯」补发时把消息回车到了别的会话（wrong_conversation）。

    可搜名字至少要有一个字母/数字或表情（Unicode So）；纯标点继续 held 交人工。
    """
    agent, store, _ = search
    assert term(agent, store, "one", {"one": "？"}) == ""
    assert term(agent, store, "two", {"two": "。。"}) == ""
    assert term(agent, store, "three", {"three": "¯"}) == ""


def test_invisible_only_nickname_is_not_searched(search):
    agent, store, _ = search
    assert term(agent, store, "one", {"one": "ㅤ \xa0ㅤ"}) == ""


def test_symbol_with_digit_still_searchable(search):
    """「0℃」这类带字母数字的仍可搜（℃ 是 So）。"""
    agent, store, _ = search
    assert term(agent, store, "one", {"one": "0℃"}) == "0℃"


def test_two_character_ascii_name_is_searchable(search):
    agent, store, _ = search
    assert term(agent, store, "one", {"one": "AB"}) == "AB"


def test_duplicate_emoji_nickname_is_searchable(search):
    """2026-12-15：同名不再判冲突，两个 🐴 也原样搜索发送。"""
    agent, store, _ = search
    assert term(agent, store, "one", {"one": "🐴", "two": "🐴"}) == "🐴"


def test_single_character_with_longer_containing_name_is_searchable(search):
    """「青」与「青冥」互为子串不再冲突：只搜「青」，由最近会话与发后回读兜底。"""
    agent, store, _ = search
    assert term(agent, store, "one", {"one": "青", "two": "青冥"}) == "青"


def test_duplicate_single_character_is_searchable(search):
    agent, store, _ = search
    assert term(agent, store, "one", {"one": "四", "two": "四"}) == "四"


def test_factory_machine_cases_are_searchable(search):
    """工厂机 2026-12-15 21:18 实测名单：短字符/子串/同名都能搜，只有纯标点与不可见不搜。"""
    agent, store, _ = search
    assert term(agent, store, "one", {"one": "想", "two": "心想事陈"}) == "想"
    assert term(agent, store, "one", {"one": "晴天🌞", "two": "晴天"}) == "晴天"
    assert term(agent, store, "one", {"one": "无", "two": "无忧花开夜微凉"}) == "无"
    assert term(agent, store, "one", {"one": "D", "two": "D"}) == "D"
    assert term(agent, store, "one", {"one": "GG", "two": "GG"}) == "GG"
    assert term(agent, store, "one", {"one": "¯", "two": "Other"}) == ""
    assert term(agent, store, "one", {"one": "ㅤ \xa0ㅤ", "two": "Other"}) == ""


def test_blank_nickname_never_produces_a_term(search):
    agent, store, _ = search
    assert term(agent, store, "one", {"one": "   "}) == ""


def test_plain_long_name_keeps_old_behaviour(search):
    agent, store, _ = search
    assert term(agent, store, "one", {"one": "王经理"}) == "王经理"


def test_short_or_emoji_name_is_allowed_for_all_routes(search):
    """2026-12-15：allow_short 不再限制放行，单字/表情在各路由都能搜。"""
    agent, store, _ = search
    assert term(agent, store, "one", {"one": "青"}, allow_short=False) == "青"
    assert term(agent, store, "one", {"one": "🐴"}, allow_short=False) == "🐴"


# ── 2026-12-15：企微搜索只命中企微通讯录，个人微信联系人不能当子串竞争 ──

def test_personal_wechat_contacts_do_not_shadow_wecom_search(search):
    """「不离」被个人微信联系人「离」「久而不离」拦住是误杀：企微搜索搜不到它们。"""
    agent, store, path = search
    set_wecom_contacts(path, [("one", "不离")])
    store.contacts.return_value = {"one": "不离", "ozyn1": "离",
                                   "ozyn2": "💞久而不离ꦿ࿐", "ozyn3": "不离不弃"}
    assert agent._recipient_search_term(store, "one", "不离") == "不离"


def test_two_letter_ascii_nickname_not_blocked_by_personal_wechat_contacts(search):
    agent, store, path = search
    set_wecom_contacts(path, [("one", "ik")])
    store.contacts.return_value = {"one": "ik", "wx1": "tiktok", "wx2": "Niki🥐",
                                   "wx3": "KiKi", "wx4": "miki"}
    assert agent._recipient_search_term(store, "one", "ik") == "ik"


def test_wecom_contact_substring_is_searchable(search):
    """企微通讯录里有人名互为子串也照常搜索发送（2026-12-15 取消冲突判断）。"""
    agent, store, path = search
    set_wecom_contacts(path, [("one", "不离"), ("two", "不离我")])
    store.contacts.return_value = {"one": "不离", "two": "不离我"}
    assert agent._recipient_search_term(store, "one", "不离") == "不离"


def test_wecom_substring_two_letter_ascii_name_is_searchable(search):
    agent, store, path = search
    set_wecom_contacts(path, [("one", "ik"), ("two", "Niko")])
    store.contacts.return_value = {"one": "ik", "two": "Niko"}
    assert agent._recipient_search_term(store, "one", "ik") == "ik"


@pytest.mark.parametrize("name", ["GG", "c", "9", "风", "🐾", "🐾🐾", "0℃", "12345", "１", "a."])
def test_short_search_can_match_unlisted_remarks_or_pinyin(search, name):
    agent, store, _ = search
    store.contacts.return_value = {"one": name, "two": "嘎嘎"}
    assert agent._search_needs_cursor(store, "self", "one", name)


@pytest.mark.parametrize("nickname", ["🐟", ".", "¯", "1a b", "🐾", "风", "张先生", "12345"])
@pytest.mark.parametrize("change", ["target", "wrong", "both", "unread", "already-read", "window", "renamed", "account", "no-frame"])
@pytest.mark.parametrize("open_only", [False, True])
def test_ambiguous_search_requires_original_unread_and_stable_frame(search, monkeypatch, change, open_only, nickname):
    agent, store, _ = search
    cid, other = "S:self_one", "S:self_two"
    store.contacts.return_value = {"one": nickname, "two": nickname if nickname in ("张先生", "🐟") else "GG"}
    before = {cid: (1, 2, int(change != "already-read")), other: (1, 3, 1)}
    after = {cid: (1, 2, int(change in ("wrong", "unread"))), other: (1, 3, int(change not in ("wrong", "both")))}
    snapshots = [before, after, after] if change == "unread" else [before, after]
    monkeypatch.setattr(agent.recipient_locator, "cursor_snapshot", MagicMock(side_effect=snapshots))
    monkeypatch.setattr(agent, "_opening_account_matches", lambda *_: store.self_id() == "self")
    monkeypatch.setattr(agent, "_recipient_ocr_enabled", False)
    monkeypatch.setattr(agent, "_guard_recipient", False)
    monkeypatch.setattr(agent, "_recipient_heading", lambda: None)
    monkeypatch.setattr(agent, "_recipient_search_field", MagicMock(side_effect=[(1, b"pre"), (1, b"term"), (1, b"term"), None]))
    frame = None if change == "no-frame" else (1, "initial")
    monkeypatch.setattr(agent, "_chat_header_frame", lambda: frame)
    monkeypatch.setattr(agent, "_outbound_snapshot", MagicMock(side_effect=[{}, {"3": "答复"}]))
    monkeypatch.setattr(agent.win, "tap", MagicMock(), raising=False)
    monkeypatch.setattr(agent.win, "hotkey", MagicMock(), raising=False)

    def sender(*args, log, **kwargs):
        nonlocal frame
        log("步骤0 前台就位")
        agent.win.hotkey("ctrl", "v")
        agent.win.tap("enter")
        log("步骤1 已回车进入会话")
        if change == "window":
            frame = (1, "switched")
        if change == "renamed":
            store.contacts.return_value["one"] = "新名字"
        if change == "account":
            store.self_id.return_value = "switched"
        if not open_only:
            agent.win.hotkey("ctrl", "v")
            log("步骤3 输入框校验通过")
            agent.win.tap("enter")
        return {"ok": True, "conversation_id": cid}

    agent.core_send.send.side_effect = sender
    evidence = {}
    result = agent._send_text(store, nickname, cid, "答复", route="reply_card_recovery" if open_only else "auto",
                              open_only=open_only, authorize=lambda: True, log_fn=MagicMock(), evidence=evidence)
    if change in ("wrong", "both", "unread", "already-read"):
        assert evidence["unsent"] and evidence["ambiguous_search"]
    if change == "already-read":
        assert result[0] == "blocked"
        agent.core_send.send.assert_not_called()
        return
    if change == "target":
        assert result[0] == ("ready" if open_only else "sent")
        if open_only:
            frame = (1, "changed-before-card")
            assert not agent._recipient_unchanged(store, cid)
    else:
        assert result[0] in ("blocked", "failed")
        assert agent.win.tap.call_count == 1
        assert agent.win.hotkey.call_count == 1


@pytest.mark.parametrize("name", [" ", "\u3164", "\u200b", ""])
@pytest.mark.parametrize("verified", [True, False])
def test_manual_attachment_resolves_blank_nickname_only_from_same_peer(search, monkeypatch, name, verified):
    agent, store, path = search
    cid = "S:self_one"
    store.contacts.return_value = {"one": name, "two": name}
    with sqlite3.connect(path) as db:
        db.execute("INSERT INTO external_user_relation_v3 VALUES ('two','CR749X','')")
        if verified:
            db.execute("INSERT INTO external_user_relation_v3 VALUES ('one','CR751K','')")
    monkeypatch.setattr(agent, "_opening_account_matches", lambda *_: True)
    monkeypatch.setattr(agent, "desktop_send_ready", lambda *_: (True, ""))
    monkeypatch.setattr(agent.compat, "wait_clipboard_writable", lambda **kw: True)
    command = {"contact_id": cid, "nickname": name, "content": "招聘信息", "id": "cmd",
               "lease_until": agent.time.time() * 1000 + 60000, "attachment": {"account_id": "self", "kind": "text"}}
    agent.core_send.send.return_value = {"ok": True, "conversation_id": cid}
    monkeypatch.setattr(agent, "_outbound_snapshot", MagicMock(side_effect=[{}, {"33": "招聘信息"}]))
    status, _, mid = agent._execute_manual_attachment(store, {"cooldown": 0}, MagicMock(), command, MagicMock())
    if verified:
        assert (status, mid) == ("succeeded", cid + ":33")
        assert agent.core_send.send.call_args.args[1] == "CR751K"
        assert agent.core_send.send.call_args.kwargs["expect_id"] == cid
    else:
        agent.core_send.send.assert_not_called()
