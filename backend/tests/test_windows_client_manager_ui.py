"""Tk window contract with a fake local service; never starts a real sender."""

import importlib
from pathlib import Path
import sys
import time

import pytest


CLIENT = Path(__file__).resolve().parents[2] / "deploy/client"
sys.path.insert(0, str(CLIENT))
pytestmark = pytest.mark.skipif(sys.platform != "win32", reason="Native Windows Tk window")
COMMIT = "a" * 40


class FixtureService:
    def __init__(self, root):
        self.root = root
        self.calls = []
        self.running = 0
        self.installed = None

    def status(self):
        self.calls.append("status")
        return {"commit": self.installed, "running": self.running, "task_enabled": False, "other_running": 0}

    def watch_status(self, previous):
        return self.status()

    def restart(self):
        self.calls.append("restart")
        return 1

    def check(self):
        self.calls.append("check")
        return {"commit": COMMIT}

    def update(self, commit, progress):
        self.calls.append(("update", commit))
        progress("fixture installation")
        self.installed = commit
        return {"commit": commit, "changed": ["autopilot.py"]}

    def update_or_restore(self, commit, progress):
        # 管理器改走 update_or_restore：安装失败时由它负责把在跑的客户端拉起来
        self.calls.append(("update_or_restore", commit))
        progress("fixture installation")
        self.installed = commit
        return {"commit": commit, "changed": ["autopilot.py"]}

    def start(self):
        self.calls.append("start")
        self.running = 1
        return 1

    def stop(self):
        self.calls.append("stop")
        self.running = 0
        return 1


@pytest.fixture(scope="module")
def tk_root():
    import tkinter as tk
    root = tk.Tk()
    root.withdraw()
    yield root
    root.destroy()


@pytest.fixture
def window(tmp_path, tk_root):
    import tkinter as tk
    module = importlib.import_module("client_manager")
    window = tk.Toplevel(tk_root)
    window.withdraw()
    service = FixtureService(tmp_path)
    app = module.ManagerWindow(window, service)
    yield app, service
    app.close()


def settle(app):
    deadline = time.monotonic() + 3
    while time.monotonic() < deadline:
        app.window.update()
        if not app.busy:
            return
        time.sleep(0.01)
    pytest.fail("GUI worker did not settle")


def test_opening_window_only_reads_local_status(window):
    app, service = window
    settle(app)
    assert set(service.calls) == {"status"}
    assert app.install_button.instate(["disabled"])
    assert "停止" in app.runtime_text.get()


def test_running_window_detects_exit_without_manual_refresh(window):
    app, service = window
    service.running = 1
    settle(app)
    service.running = 0
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        app.window.update()
        if "停止" in app.runtime_text.get():
            assert not app.busy
            assert not app.start_button.instate(["disabled"])
            return
        time.sleep(0.01)
    pytest.fail("GUI kept an exited process on screen")


def test_check_and_install_never_start_sender(window):
    app, service = window
    settle(app)
    app.check_button.invoke()
    assert app.busy
    assert app.check_button.instate(["disabled"])
    settle(app)
    assert app.latest_text.get() == COMMIT
    assert not app.install_button.instate(["disabled"])
    app.install_button.invoke()
    settle(app)
    assert ("update_or_restore", COMMIT) in service.calls
    assert "start" not in service.calls
    assert app.current_text.get() == COMMIT
    assert "未启动" in app.message_text.get()


def test_matching_current_and_latest_versions_disable_update(window):
    app, service = window
    service.installed = COMMIT
    settle(app)
    app.check_button.invoke()
    settle(app)
    assert app.current_text.get() == COMMIT
    assert app.latest_text.get() == COMMIT
    assert app.install_button.instate(["disabled"])
    assert app.install_button.cget("text") == "已是最新版本"
    assert "已是该发布版本" in app.message_text.get()
    app.install_button.invoke()
    assert not any(isinstance(call, tuple) and call[0] == "update" for call in service.calls)


def test_network_failure_is_visible_without_changing_current_version(window):
    app, service = window
    settle(app)
    before = app.current_text.get()
    def fail():
        raise OSError("fixture offline")
    service.check = fail
    app.check_button.invoke()
    settle(app)
    assert app.current_text.get() == before
    assert "失败" in app.message_text.get()
    assert app.install_button.instate(["disabled"])
    assert "start" not in service.calls


def test_start_requires_confirmation_and_running_client_blocks_install(window, monkeypatch):
    app, service = window
    settle(app)
    module = importlib.import_module("client_manager")
    monkeypatch.setattr(module.messagebox, "askyesno", lambda *a, **kw: False)
    app.start_button.invoke()
    assert "start" not in service.calls
    monkeypatch.setattr(module.messagebox, "askyesno", lambda *a, **kw: True)
    app.start_button.invoke()
    settle(app)
    assert "start" in service.calls
    app.check_button.invoke()
    settle(app)
    assert app.install_button.instate(["disabled"])
    assert not app.stop_button.instate(["disabled"])


@pytest.mark.parametrize(("startup_status", "mode", "label", "enabled"), [
    ("ready", {"ready": True, "age": 0}, "回复已启动", False),
    ("ready", {"ready": True, "age": 21}, "恢复回复", True),
    ("ready", {"ready": False, "age": 0}, "恢复回复", True),
    ("ready", None, "恢复回复", True),
    ("failed", None, "恢复回复", True),
    ("starting", None, "回复启动中", False),
    ("initializing", None, "回复启动中", False),
    ("waiting_login", None, "等待企微登录", False),
    ("waiting_wecom", None, "等待打开企微", False),
])
def test_start_button_reports_active_reply_status(window, startup_status, mode, label, enabled):
    app, service = window
    settle(app)
    state = {**service.status(), "running": 1, "startup_status": startup_status}
    if mode is not None:
        state["reply_mode"] = {"ready": mode["ready"], "local_at": time.time() - mode["age"]}
    app._apply_state(state)
    app._buttons()
    assert app.start_button.cget("text") == label
    assert app.start_button.instate(["!disabled"]) is enabled
    assert app.restart_button.instate(["!disabled"])
    assert app.stop_button.instate(["!disabled"])

    app._apply_state(service.status())
    app._buttons()
    assert app.start_button.cget("text") == "启动回复"
    assert app.start_button.instate(["!disabled"])


@pytest.mark.parametrize(("running", "other_running"), [(2, 0), (1, 1), (0, 1)])
def test_start_button_does_not_offer_recovery_with_conflicting_processes(window, running, other_running):
    app, service = window
    settle(app)
    app._apply_state({**service.status(), "running": running, "other_running": other_running,
                      "startup_status": "ready"})
    app._buttons()
    assert app.start_button.cget("text") != "恢复回复"
    assert app.start_button.instate(["disabled"])


def test_start_button_recovery_confirms_and_restarts_existing_process(window, monkeypatch):
    app, service = window
    settle(app)
    module = importlib.import_module("client_manager")
    service.running = 1
    app._apply_state({**service.status(), "startup_status": "ready"})
    app._buttons()

    monkeypatch.setattr(module.messagebox, "askyesno", lambda *a, **kw: False)
    app.start_button.invoke()
    assert "restart" not in service.calls
    monkeypatch.setattr(module.messagebox, "askyesno", lambda *a, **kw: True)
    app.start_button.invoke()
    settle(app)
    assert service.calls.count("restart") == 1
    assert "start" not in service.calls


def test_recipient_verification_block_is_visible_even_with_fresh_reply_mode(window):
    app, service = window
    settle(app)
    app._apply_state({
        **service.status(),
        "running": 1,
        "startup_status": "ready",
        "reply_mode": {
            "ready": True, "local_at": time.time(), "effective": "agent",
            "send_issue": "recipient_verification",
        },
    })
    app._buttons()

    assert app.runtime_text.get() == "发送受阻：未通过企微收件人核验"
    assert app.start_button.cget("text") == "恢复回复"
    assert app.start_button.instate(["!disabled"])


def test_recipient_picker_disables_restart_recovery_until_desktop_clears(window):
    app, service = window
    settle(app)
    mode = {"ready": True, "local_at": time.time(), "effective": "agent", "send_issue": "recipient_picker_open"}
    state = {**service.status(), "running": 1, "startup_status": "ready", "reply_mode": mode}
    app._apply_state(state)
    app._buttons()
    assert "选人窗口" in app.runtime_text.get()
    assert app.start_button.instate(["disabled"])

    app._apply_state({**state, "reply_mode": {**mode, "send_issue": ""}})
    app._buttons()
    assert app.start_button.cget("text") == "回复已启动"
