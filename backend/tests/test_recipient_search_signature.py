"""单字 / 表情 / 符号 / 同名昵称的搜索词选择（2026-12-15 更新）。

2026-12-14 的规则是「本机全部会话与联系人里唯一才允许原样搜索」，
同名、互为子串（`青` 与 `青冥`）仍然 held。2026-12-15 用户确认取消
同名/互为子串冲突判断：企微搜索虽是子串包含匹配，但队列只处理每个
会话最新一条消息，同一时间十分钟内不会并发处理两个同名会话，搜索
默认落到最近会话，发送后仍有 target_match 回读兜底。

因此单字、表情、同名、互为子串都允许搜索发送；只有纯标点/符号
（如 `¯`、`？`）和全不可见字符（如 `ㅤ \\xa0ㅤ`）仍不可搜、交人工。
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
