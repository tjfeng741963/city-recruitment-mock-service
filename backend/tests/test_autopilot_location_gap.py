"""开场位置卡必须与上一条消息隔开才能续发。

2026-12-03 实测：开场「文本 → 位置卡」间隔 0 秒（页面显示「间隔 0 秒继续」）时，
10:41「清晨」、14:30「动摇」两次刚按完回车企微就被踢回登录页；14:30 那张卡
压根没进本地库，客户只收到招聘信息。

位置卡在 #154 之后走「独立续发」，这里保证续发时间同时受配置间隔、会话冷却
和最小间隔三者约束——任何一个为 0 都不会退回「紧跟文字发」。
"""

from __future__ import annotations

import pytest

from tests.agent_loader import load_autopilot


@pytest.fixture
def agent():
    return load_autopilot()


def test_zero_delay_and_no_cooldown_still_waits_min_gap(agent):
    """配置写 0 秒、冷却也没有时，位置卡也必须等满最小间隔。"""
    now = 1000.0
    assert agent._opening_card_due(now, 0, 0) == now + agent._LOCATION_MIN_GAP


def test_cooldown_is_used_when_larger_than_min_gap(agent):
    now = 1000.0
    assert agent._opening_card_due(now, 0, 8) == now + 8


def test_long_configured_delay_wins(agent):
    now = 1000.0
    assert agent._opening_card_due(now, 12.5, 8) == now + 12.5


def test_negative_delay_never_shortens_the_gap(agent):
    now = 1000.0
    assert agent._opening_card_due(now, -5, 0) == now + agent._LOCATION_MIN_GAP
