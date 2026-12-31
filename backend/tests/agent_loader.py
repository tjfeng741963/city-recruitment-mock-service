"""Load agent orchestration with all desktop input APIs isolated."""

from __future__ import annotations

import ctypes
import importlib.util
import sys
from pathlib import Path
from unittest.mock import MagicMock, patch

AGENT_DIR = Path(__file__).resolve().parents[2] / "agent"

# brain.py 与 autopilot 同目录，build_brain 里 `import brain` 需要 agent 目录
# 在 sys.path 上；worker 子进程里 main() 也会走到，所以这里永久插入不恢复。
if str(AGENT_DIR) not in sys.path:
    sys.path.insert(0, str(AGENT_DIR))


def _load_module(name: str):
    spec = importlib.util.spec_from_file_location(name, AGENT_DIR / f"{name}.py")
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


def load_autopilot(*, mock_send_window=True):
    stubs = {
        name: MagicMock()
        for name in (
            "wecom_io_core", "wecom_io_core.win", "wecom_io_core.send",
            "wecom_io_core.store", "compat", "reply_store", "login_watch",
            "login_code",
        )
    }
    # send 的媒体函数给真实签名：MagicMock 迭代默认是空的，直接解包会炸
    stubs["wecom_io_core.send"].split_media_marks = MagicMock(
        side_effect=lambda text: (text or "", [])
    )
    stubs["wecom_io_core.send"].paste_media = MagicMock(return_value=(True, "stub"))
    stubs["wecom_io_core.store"]._pb_text.side_effect = lambda content: content
    stubs["reply_store"].RECIPIENT_ALIAS_MISSING = "此会话没有可唯一搜索的企微名称，已单独保留待回复记录"
    with (
        patch.dict(sys.modules, stubs),
        patch.object(sys, "path", list(sys.path)),
        patch.object(ctypes, "WinDLL", MagicMock(), create=True),
    ):
        # brain.py 与 autopilot 同目录（agent/），build_brain 里 `import brain`
        # 需要 agent 目录在 sys.path 上。
        sys.path.insert(0, str(AGENT_DIR))
        queue = _load_module("reply_store")
        for name in ("queue_rank", "reply_target_key", "is_contact_welcome"):
            setattr(stubs["reply_store"], name, getattr(queue, name))
        sys.modules["reply_store"] = stubs["reply_store"]
        _load_module("client")
        module = _load_module("autopilot")
        # Hosted Windows CI is not an interactive client desktop. Every test
        # controls the read-only probe explicitly; never query its real session.
        if mock_send_window:
            module.desktop_send_ready = MagicMock(return_value=(True, ""))
        # 生产默认不再用 OCR 认名字（见 autopilot 里 _recipient_ocr_enabled 的注释）。
        # 测试里显式打开，继续验证「读得出就核对」这条能力；要验证关闭后的行为，
        # 用例自行 monkeypatch 成 False。
        module._recipient_ocr_enabled = True
        return module


def stub_text_readback(agent, monkeypatch):
    """Give orchestration tests deterministic outgoing rows for simulated sends."""
    def snapshot(store, cid, **_):
        return {
            str(index): call.args[2]
            for index, call in enumerate(agent.core_send.send.call_args_list, start=1)
            if call.kwargs.get("expect_id") == cid
        }

    monkeypatch.setattr(agent, "_outbound_snapshot", snapshot)


def load_reply_store(path: Path):
    with patch.dict(sys.modules):
        module = _load_module("reply_store")
    module.DB_PATH = path
    module.init()
    return module
