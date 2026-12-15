"""Run the frozen sender against simulated Windows input and a private-chat reader."""

import importlib.util
import sys
from time import monotonic, time as wall_time
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import pytest

from tests.agent_loader import AGENT_DIR, load_autopilot, load_reply_store


ACCOUNT = "owner"
TARGET = "S:owner_target"
OTHER = "S:owner_other"
BODY = "test reply"


@pytest.fixture
def desktop(monkeypatch):
    agent = load_autopilot()
    store = MagicMock()
    store.self_id.return_value = ACCOUNT
    store.contacts.return_value = {"target": "Candidate", "other": "Unrelated"}
    state = SimpleNamespace(hwnd=101, account=ACCOUNT, cid=OTHER, search=False, selected=TARGET,
                            clipboard="", draft="existing draft", actions=[], rows={}, switch="", focus="composer",
                            searches={})
    store.messages.return_value = []
    win = agent.win
    win.win32gui.GetForegroundWindow.side_effect = lambda: state.hwnd
    win.find_window.return_value = {"hwnd": 101, "rect": (0, 0, 900, 700)}
    win.ensure_foreground.return_value = True
    win.wait_visible.return_value = True
    win.wxwork_alive.return_value = True
    win.get_clipboard.side_effect = lambda: state.clipboard

    def change():
        state.cid = OTHER

    def hotkey(*keys):
        if keys == ("ctrl", "f"):
            if state.switch != "search-no-op":
                state.search = True
                state.focus = "search"
        if keys == ("ctrl", "a") and state.search and state.switch == "search-lost-focus":
            state.focus = "history"
            state.search = False
            return
        if keys == ("ctrl", "a") and not state.search:
            state.actions.append("select-draft")
            if state.switch == "before-delete":
                change()
        if keys == ("ctrl", "v") and not state.search:
            state.actions.append("paste")
            state.draft = state.clipboard
            if state.switch == "after-paste":
                change()
        if keys == ("ctrl", "c"):
            state.clipboard = state.draft
            if state.switch == "before-submit":
                change()

    def tap(key):
        if key == "delete":
            state.actions.append("clear")
            state.draft = ""
        if key == "enter" and state.search:
            state.search = False
            state.cid = state.searches.get(state.clipboard, state.selected)
            state.focus = "composer"
        elif key == "enter":
            state.actions.append("submit")
            state.rows.setdefault(state.cid, {})["42"] = state.draft

    def set_clipboard(content):
        state.clipboard = content
        if content == BODY and state.switch == "before-paste":
            change()

    win.set_clipboard.side_effect = set_clipboard
    win.hotkey.side_effect = hotkey
    win.tap.side_effect = tap
    win.click.side_effect = lambda *_: state.actions.append("click")
    monkeypatch.setattr(agent, "time", SimpleNamespace(time=lambda: 100.0, sleep=lambda _: None, monotonic=monotonic))
    monkeypatch.setattr(agent, "log", MagicMock())
    monkeypatch.setattr(agent, "_recipient_ocr_enabled", False)
    monkeypatch.setattr(agent, "_foreground_sample", lambda: {"foreground_pid": 13, "window_class": "WeWorkWindow"})
    monkeypatch.setattr(agent, "_recipient_search_choice", lambda *_a, **_kw: ("Candidate", "Candidate", False))
    monkeypatch.setattr(agent, "_local_recipient_term", lambda *_: "Candidate")
    monkeypatch.setattr(agent, "_recipient_search_field", lambda: (101, b"search") if state.search else None)
    monkeypatch.setattr(agent, "_recipient_heading", MagicMock(return_value=None))
    monkeypatch.setattr(agent, "_outbound_snapshot", lambda _, cid, **kw: dict(state.rows.get(cid, {})))
    monkeypatch.setattr(agent, "_local_message_watermark", lambda _: 41)

    spec = importlib.util.spec_from_file_location("wecom_io_core.frozen_test_sender", AGENT_DIR / "wecom_io_core" / "send.py")
    core = importlib.util.module_from_spec(spec)
    with patch.dict(sys.modules, {"wecom_io_core": SimpleNamespace(win=win)}):
        spec.loader.exec_module(core)
    core.time = agent.time
    core._sent_snapshot = lambda _: set()
    core._find_new_sent = lambda *_: next(iter(state.rows), "")
    monkeypatch.setattr(agent, "core_send", core)
    monkeypatch.setattr(agent, "_require_active_private_chat", True, raising=False)
    monkeypatch.setattr(agent, "_active_private_chat_reader",
                        lambda: agent._ChatObservation(state.account, state.cid, state.hwnd, state.focus))
    return agent, store, state


@pytest.mark.parametrize("route", ["auto", "opening", "recontact", "appointment_notice", "manual"])
def test_search_that_stays_in_old_chat_cannot_clear_paste_or_send(desktop, route):
    agent, store, state = desktop
    state.selected = OTHER
    evidence = {}
    result = agent._send_text(store, "Candidate", TARGET, BODY, route=route, authorize=lambda: True,
                              log_fn=MagicMock(), evidence=evidence)
    assert result[0] == "blocked"
    assert evidence["unsent"] is True
    assert state.actions == [] and state.draft == "existing draft" and not state.rows


@pytest.mark.parametrize(("stage", "expected", "status"), [
    ("before-delete", ["select-draft"], "blocked"),
    ("before-paste", ["select-draft", "clear"], "blocked"),
    ("after-paste", ["select-draft", "clear", "paste"], "unknown"),
    ("before-submit", ["select-draft", "clear", "paste", "select-draft"], "unknown"),
])
def test_switch_between_actions_blocks_the_next_write(desktop, stage, expected, status):
    agent, store, state = desktop
    state.switch = stage
    evidence = {}
    result = agent._send_text(store, "Candidate", TARGET, BODY, route="auto", log_fn=MagicMock(), evidence=evidence)
    assert result[0] == status
    assert evidence.get("unsent", False) == (status == "blocked")
    assert state.actions == expected and not state.rows


def test_wrong_chat_does_not_block_the_next_verified_chat(desktop):
    agent, store, state = desktop
    state.selected = OTHER
    assert agent._send_text(store, "Candidate", TARGET, BODY, route="auto", log_fn=MagicMock())[0] == "blocked"
    state.selected = TARGET
    assert agent._send_text(store, "Candidate", TARGET, BODY, route="auto", log_fn=MagicMock()) == (
        "sent", "已发送并回读确认", TARGET + ":42")
    assert state.rows == {TARGET: {"42": BODY}}
    agent._recipient_heading.assert_not_called()


def test_ledger_holds_wrong_chat_and_sends_next_private_reply(desktop, monkeypatch, tmp_path):
    agent, store, state = desktop
    state.searches = {"Candidate": OTHER, "Unrelated": OTHER}
    monkeypatch.setattr(agent, "_recipient_search_choice", lambda _, cid, **_kw:
                        ("Candidate", "Candidate", False) if cid == TARGET else ("Unrelated", "Unrelated", False))
    ledger = load_reply_store(tmp_path / "reply.db")
    ledger.queue_context(ACCOUNT, "test-epoch")
    stamp = int(wall_time()) - 30
    monkeypatch.setattr(agent.time, "time", wall_time)
    for mid, cid, peer in ((1, TARGET, "target"), (2, OTHER, "other")):
        assert ledger.record_incoming({
            "id": mid, "conv_id": cid, "conv_name": store.contacts.return_value[peer], "sender_id": peer,
            "is_self": False, "type": 2, "text": "When is the interview?", "time": stamp + mid,
        })
    brain = MagicMock(reply_provider="agent")
    brain.flow.return_value = {"nodes": []}
    brain.opening.return_value = {"ok": False, "items": []}
    brain.chat.return_value = {"ok": True, "reply": BODY, "trace_id": "reply-trace"}
    monkeypatch.setattr(agent, "rlog", ledger)
    monkeypatch.setattr(agent, "_brain", brain)
    monkeypatch.setattr(agent, "_flow_state", agent.flow_state_mod.FlowState(tmp_path / "flow.db"))
    monkeypatch.setattr(agent, "GREET_STATE", tmp_path / ".greeted.json")
    monkeypatch.setattr(agent.remote_cfg, "takeover_sessions", set)
    monkeypatch.setattr(agent.remote_cfg, "abandoned_sessions", set)
    agent._save_greeted({TARGET, OTHER})

    stats = agent.drain(store, {"target": "all", "cooldown": 0})

    assert (stats["blocked"], stats["sent"]) == (1, 1), stats
    assert state.rows == {OTHER: {"42": BODY}}
    reopened = load_reply_store(tmp_path / "reply.db")
    rows = {row["conv_id"]: row for row in reopened.recent()}
    assert rows[TARGET]["status"] == "held"
    assert rows[OTHER]["status"] == "sent"
    assert reopened.pending(include_failed=True) == []


@pytest.mark.parametrize("route", ["image", "location"])
def test_follow_on_attachment_checks_again_after_existing_foreground_restore(desktop, monkeypatch, route):
    agent, store, state = desktop
    state.cid = TARGET

    def sender(*_args, **_kw):
        # Both real attachment senders restore foreground before their existing click.
        state.hwnd = 102
        try:
            agent.win.click(1, 2)
            agent.win.hotkey("ctrl", "v")
            agent.win.tap("enter")
        except agent._RecipientUnverified:
            return False, "blocked"
        return True, "sent"

    if route == "image":
        monkeypatch.setattr(agent.core_send, "paste_media", sender)
        assert agent._send_media(store, TARGET, "photo", MagicMock(), route="faq")[0] == "blocked"
    else:
        monkeypatch.setattr(agent.location_card, "send_card", sender)
        assert agent._send_location_to_recipient(store, TARGET, 113, 23, "address", "name") == (
            False, agent._RECIPIENT_BLOCKED)
    assert state.actions == [] and not state.rows


@pytest.mark.parametrize("stage", ["provider-missing", "provider-failure", "account-changed", "group", "self"])
def test_live_reader_absence_or_wrong_selection_does_not_fall_back_to_title(desktop, monkeypatch, stage):
    agent, store, state = desktop
    state.selected = {"group": "R:group", "self": "S:owner_owner"}.get(stage, TARGET)
    if stage == "provider-missing":
        monkeypatch.setattr(agent, "_active_private_chat_reader", None)
    elif stage == "provider-failure":
        monkeypatch.setattr(agent, "_active_private_chat_reader", MagicMock(side_effect=OSError))
    elif stage == "account-changed":
        state.account = "different"
    # Even a matching legacy heading cannot replace the live identity.
    agent._recipient_heading.return_value = (101, b"title", b"", None, True)
    assert agent._send_text(store, "Candidate", TARGET, BODY, route="auto", log_fn=MagicMock())[0] == "blocked"
    assert not state.actions and not state.rows
    agent._recipient_heading.assert_not_called()


@pytest.mark.parametrize("stage", ["search-no-op", "search-lost-focus"])
def test_search_needs_actual_search_control_focus(desktop, stage):
    agent, store, state = desktop
    state.switch = stage
    assert agent._send_text(store, "Candidate", TARGET, BODY, route="auto", log_fn=MagicMock())[0] == "blocked"
    assert state.actions == [] and state.draft == "existing draft" and not state.rows


@pytest.mark.parametrize("prepare_draft", [True, False])
def test_open_only_confirms_live_chat_before_returning_ready(desktop, prepare_draft):
    agent, store, state = desktop
    state.selected = OTHER
    args = dict(route="appointment_notice", log_fn=MagicMock(), authorize=lambda: True,
                open_only=True, prepare_draft=prepare_draft)
    assert agent._send_text(store, "Candidate", TARGET, "", **args)[0] == "blocked"
    assert state.actions == []
    state.selected = TARGET
    assert agent._send_text(store, "Candidate", TARGET, "", **args)[0] == "ready"
    assert state.actions == (["select-draft", "clear"] if prepare_draft else [])
    assert not state.rows
    agent._recipient_heading.assert_not_called()


@pytest.mark.parametrize("route", ["image", "location"])
def test_attachment_selection_changes_after_paste_is_unknown(desktop, monkeypatch, route):
    agent, store, state = desktop
    state.cid = TARGET
    state.switch = "after-paste"

    def sender(*_args, **_kw):
        try:
            agent.win.click(1, 2)
            agent.win.hotkey("ctrl", "v")
            agent.win.tap("enter")
        except agent._RecipientUnverified:
            return False, "blocked"
        return True, "sent"

    if route == "image":
        monkeypatch.setattr(agent.core_send, "paste_media", sender)
        assert agent._send_media(store, TARGET, "photo", MagicMock(), route="faq") == (
            "unknown", agent._ATTACHMENT_PASTE_UNVERIFIED)
    else:
        monkeypatch.setattr(agent.location_card, "send_card", sender)
        assert agent._send_opening_card(store, TARGET, {"lng": 113, "lat": 23, "address": "a", "name": "n"},
                                        {}, "", lambda: True, lambda: True)[0] == "unknown"
    assert state.actions == ["click", "paste"] and not state.rows
