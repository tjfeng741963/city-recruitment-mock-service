"""单字 / 表情 / 纯符号昵称的搜索词选择（2026-12-14）。

旧实现两个门槛把这类昵称永久判成「没有可唯一搜索的名称」：
`_recipient_search_key()` 只留 isalnum（表情、符号归一化成空串），
`_opening_recovery_term_safe()` 要求 len>1（中文）/ len>2（英文）。
这里锁定新规则：**本机全部会话与联系人里唯一，就允许原样搜索**；
同名、或互为子串（`青` 与 `青冥`）仍然不放行。
"""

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
    store = MagicMock()
    store.self_id.return_value = "self"
    store._conn.side_effect = lambda _: sqlite3.connect(path)
    store.sessions.return_value = []
    return agent, store


def term(agent, store, peer: str, contacts: dict[str, str], *, allow_short: bool = True) -> str:
    store.contacts.return_value = contacts
    return agent._recipient_search_term(store, peer, contacts.get(peer, ""), allow_short=allow_short)


def test_single_chinese_character_is_searchable_when_unique(search):
    agent, store = search
    assert term(agent, store, "one", {"one": "青"}) == "青"


def test_emoji_only_nickname_is_searchable_when_unique(search):
    agent, store = search
    assert term(agent, store, "one", {"one": "🐴"}) == "🐴"
    assert term(agent, store, "two", {"two": "🐟"}) == "🐟"


def test_punctuation_only_nickname_is_not_searched_even_when_unique(search):
    """2026-12-15 现场：纯标点「¯」补发时把消息回车到了别的会话（wrong_conversation）。

    可搜名字至少要有一个字母/数字或表情（Unicode So）；纯标点继续 held 交人工。
    """
    agent, store = search
    assert term(agent, store, "one", {"one": "？"}) == ""
    assert term(agent, store, "two", {"two": "。。"}) == ""
    assert term(agent, store, "three", {"three": "¯"}) == ""


def test_symbol_with_digit_still_searchable(search):
    """「0℃」这类带字母数字的仍可搜（℃ 是 So）。"""
    agent, store = search
    assert term(agent, store, "one", {"one": "0℃"}) == "0℃"


def test_two_character_ascii_name_is_searchable_when_unique(search):
    agent, store = search
    assert term(agent, store, "one", {"one": "AB"}) == "AB"


def test_duplicate_emoji_nickname_stays_unsearchable(search):
    agent, store = search
    assert term(agent, store, "one", {"one": "🐴", "two": "🐴"}) == ""


def test_single_character_blocks_when_a_longer_name_contains_it(search):
    """「青」与「青冥」互为子串：企微搜索会同时命中，不能按唯一放行。"""
    agent, store = search
    assert term(agent, store, "one", {"one": "青", "two": "青冥"}) == ""


def test_duplicate_single_character_stays_unsearchable(search):
    agent, store = search
    assert term(agent, store, "one", {"one": "四", "two": "四"}) == ""


def test_blank_nickname_never_produces_a_term(search):
    agent, store = search
    assert term(agent, store, "one", {"one": "   "}) == ""


def test_plain_long_name_keeps_old_behaviour(search):
    agent, store = search
    assert term(agent, store, "one", {"one": "王经理"}) == "王经理"


def test_short_or_emoji_name_is_not_used_for_openings(search):
    """开场/新联系人事件保持保守：没有正文，只凭短名去开场等于问候陌生人。"""
    agent, store = search
    assert term(agent, store, "one", {"one": "青"}, allow_short=False) == ""
    assert term(agent, store, "one", {"one": "🐴"}, allow_short=False) == ""




# ── 2026-12-15：企微搜索只命中企微通讯录，个人微信联系人不能当子串竞争 ──

@pytest.fixture
def wecom_search(tmp_path):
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


def set_wecom_contacts(path, rows):
    with sqlite3.connect(path) as db:
        db.execute("DELETE FROM user_table")
        db.executemany("INSERT INTO user_table VALUES (?,?)", rows)


def test_personal_wechat_contacts_do_not_shadow_wecom_search(wecom_search):
    """「不离」被个人微信联系人「离」「久而不离」拦住是误杀：企微搜索搜不到它们。"""
    agent, store, path = wecom_search
    set_wecom_contacts(path, [("one", "不离")])
    store.contacts.return_value = {"one": "不离", "ozyn1": "离",
                                   "ozyn2": "💞久而不离ꦿ࿐", "ozyn3": "不离不弃"}
    assert agent._recipient_search_term(store, "one", "不离") == "不离"


def test_two_letter_ascii_nickname_not_blocked_by_personal_wechat_contacts(wecom_search):
    agent, store, path = wecom_search
    set_wecom_contacts(path, [("one", "ik")])
    store.contacts.return_value = {"one": "ik", "wx1": "tiktok", "wx2": "Niki🥐",
                                   "wx3": "KiKi", "wx4": "miki"}
    assert agent._recipient_search_term(store, "one", "ik") == "ik"


def test_wecom_contact_substring_still_blocks(wecom_search):
    """企微通讯录里真有人名互为子串时仍然不放行。"""
    agent, store, path = wecom_search
    set_wecom_contacts(path, [("one", "不离"), ("two", "不离我")])
    store.contacts.return_value = {"one": "不离", "two": "不离我"}
    assert agent._recipient_search_term(store, "one", "不离") == ""


def test_wecom_substring_blocks_two_letter_ascii_name(wecom_search):
    agent, store, path = wecom_search
    set_wecom_contacts(path, [("one", "ik"), ("two", "Niko")])
    store.contacts.return_value = {"one": "ik", "two": "Niko"}
    assert agent._recipient_search_term(store, "one", "ik") == ""


# ── 2026-12-15：企微搜索只命中企微通讯录，个人微信联系人不能当子串竞争 ──

@pytest.fixture
def wecom_search(tmp_path):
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


def set_wecom_contacts(path, rows):
    with sqlite3.connect(path) as db:
        db.execute("DELETE FROM user_table")
        db.executemany("INSERT INTO user_table VALUES (?,?)", rows)


def test_personal_wechat_contacts_do_not_shadow_wecom_search(wecom_search):
    """「不离」被个人微信联系人「离」「久而不离」拦住是误杀：企微搜索搜不到它们。"""
    agent, store, path = wecom_search
    set_wecom_contacts(path, [("one", "不离")])
    store.contacts.return_value = {"one": "不离", "ozyn1": "离",
                                   "ozyn2": "💞久而不离ꦿ࿐", "ozyn3": "不离不弃"}
    assert agent._recipient_search_term(store, "one", "不离") == "不离"


def test_two_letter_ascii_nickname_not_blocked_by_personal_wechat_contacts(wecom_search):
    agent, store, path = wecom_search
    set_wecom_contacts(path, [("one", "ik")])
    store.contacts.return_value = {"one": "ik", "wx1": "tiktok", "wx2": "Niki🥐",
                                   "wx3": "KiKi", "wx4": "miki"}
    assert agent._recipient_search_term(store, "one", "ik") == "ik"


def test_wecom_contact_substring_still_blocks(wecom_search):
    """企微通讯录里真有人名互为子串时仍然不放行。"""
    agent, store, path = wecom_search
    set_wecom_contacts(path, [("one", "不离"), ("two", "不离我")])
    store.contacts.return_value = {"one": "不离", "two": "不离我"}
    assert agent._recipient_search_term(store, "one", "不离") == ""


def test_wecom_substring_blocks_two_letter_ascii_name(wecom_search):
    agent, store, path = wecom_search
    set_wecom_contacts(path, [("one", "ik"), ("two", "Niko")])
    store.contacts.return_value = {"one": "ik", "two": "Niko"}
    assert agent._recipient_search_term(store, "one", "ik") == ""
