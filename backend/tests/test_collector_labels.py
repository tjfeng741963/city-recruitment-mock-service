from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "agent"))

import collector  # noqa: E402


def test_type0_is_text():
    """企微 5.0 的新文本格式：0a .. 0a 5c + UTF-8 正文。"""
    raw = b"\x0a\x62\x08\x00\x12\x5e\x0a\x5c" + "明天带行李过去吗".encode("utf-8")
    text, ctype = collector._decode_content(raw, 0)
    assert ctype == "text"
    assert text == "明天带行李过去吗"


def test_legacy_text_types_still_work():
    for code in (1, 2, 573):
        text, ctype = collector._decode_content("你好".encode("utf-8"), code)
        assert (text, ctype) == ("你好", "text")


def test_media_has_no_body():
    """图片 protobuf 里有 wework.qpic.cn 地址，不能当正文上报。"""
    raw = b"\x0a\x40https://wework.qpic.cn/wwpic/abc/0\x10\x01"
    text, ctype = collector._decode_content(raw, 29)
    assert text == ""
    assert ctype == "type29"
    assert collector.media_label(ctype) == "[图片]"


def test_labels_cover_measured_types():
    assert collector.media_label("type6") == "[位置]"
    assert collector.media_label("type29") == "[图片]"
    assert collector.media_label("type41") == "[图片]"
    assert collector.media_label("type104") == "[图片]"
    assert collector.media_label("type101") == "[视频]"
    assert collector.media_label("type31") == "[链接]"
    assert collector.media_label("type1011") == "[系统]"
    assert collector.media_label("type9999") == "[媒体]"
    assert collector.media_label("") == "[媒体]"


def test_autopilot_and_collector_maps_agree():
    """两份映射必须一致，否则看板和服务端会出现两种叫法。"""
    from tests.agent_loader import load_autopilot

    module = load_autopilot()
    assert module._MEDIA_LABELS == collector._MEDIA_LABELS
