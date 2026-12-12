"""Subprocess fixture: real journal/client, isolated desktop APIs."""
from contextlib import redirect_stderr, redirect_stdout
import io
import json
from pathlib import Path
import sqlite3
import sys
from unittest.mock import MagicMock

from tests.agent_loader import load_autopilot, load_reply_store

OWNER = "100001"
CONTACT = "200002"
CONVERSATION = f"S:{OWNER}_{CONTACT}"
NICKNAME = "Recovery fixture"
SEARCH_TERM = "Recovery"


def run(folder: Path, phase: str):
    cfg = json.loads((folder / "config.json").read_text(encoding="utf-8"))
    agent = load_autopilot()
    agent.ROOT = folder
    agent.rlog = load_reply_store(folder / "reply_log.db")
    events = {"sender_calls": 0, "brain_calls": 0}
    store = MagicMock()
    store.sessions.return_value = [{"name": NICKNAME, "id": CONVERSATION}]
    store.self_id.return_value = OWNER
    store.contacts.return_value = {CONTACT: NICKNAME}
    message_db = MagicMock()
    message_db.execute.return_value.fetchall.side_effect = [
        [], [(102, "synthetic recovery reply")],
    ]
    user_db = folder / "user.db"
    with sqlite3.connect(user_db) as db:
        db.execute("CREATE TABLE IF NOT EXISTS external_user_relation_v3 (user_id, real_remarks, remarks)")
    store._conn.side_effect = lambda name: sqlite3.connect(user_db) if name == "user.db" else message_db

    agent._recipient_search_field = MagicMock(side_effect=[(1, b"empty"), (1, b"term"), (1, b"term"), None])
    agent._recipient_heading = MagicMock(return_value=(1, b"heading"))
    agent._recognize_recipient_heading = MagicMock(return_value=NICKNAME)

    def sender(_store, name, _body, *, expect_id, verify_db, log):
        if phase != "pump":
            raise AssertionError("Recovery must not invoke the sender")
        assert (name, expect_id, verify_db) == (SEARCH_TERM, CONVERSATION, True)
        log("步骤0 前台就位")
        agent.win.tap("enter")
        log("步骤1 已进入会话")
        agent.win.hotkey("ctrl", "v")
        log("步骤3 输入框校验通过")
        agent.win.tap("enter")
        log("步骤4 已回车发送")
        events["sender_calls"] += 1
        return {"ok": True, "conversation_id": "", "detail": "isolated sender fixture"}

    agent.core_send.send.side_effect = sender
    agent.compat.wait_clipboard_writable.return_value = True
    agent.Store.side_effect = AssertionError("CLI recovery must not initialize a desktop Store")
    bridge = agent.agent_client.BridgeClient(cfg["bridge_server"], cfg["bridge_token"], cfg["device_code"])
    result = {}
    if phase == "pump":
        result["stats"] = agent.pump_commands(store, {"cooldown": 0, "dry_run": False}, bridge=bridge)
    elif phase == "flush":
        sys.argv = ["autopilot.py", "--flush-receipts"]
        result["exit_code"] = agent.main()
        result["stats"] = agent.pump_commands(store, {"cooldown": 0, "dry_run": False}, bridge=bridge)
        assert not agent.Store.called
    elif phase in {"hold", "held-restart"}:
        if phase == "hold":
            agent.rlog.record_incoming({"id": 10, "conv_id": CONVERSATION, "conv_name": NICKNAME, "text": "synthetic question", "type": 2, "time": 100})
        agent._brain = MagicMock()

        def answer(*args, **kwargs):
            events["brain_calls"] += 1
            if phase == "hold":
                return {"ok": False, "detail": "synthetic agent unavailable"}
            return {"ok": True, "reply": "recovered agent answer", "parts": ["recovered agent answer"], "medias": [], "detail": "ok"}

        agent._brain.chat.side_effect = answer
        agent._brain.opening.return_value = {"ok": False, "items": [], "detail": "no opening"}
        result["stats"] = agent.drain(store, {"cooldown": 0, "reply_first": "1", "reply_next": "233", "brain": {"mode": "agent"}})
    elif phase == "retry-held":
        sys.argv = ["autopilot.py", "--retry-held"]
        result["exit_code"] = agent.main()
        assert not agent.Store.called
    else:
        raise AssertionError("Unexpected fixture phase")
    result["events"] = events
    result["receipt_counts"] = agent.rlog.manual_receipt_counts(bridge.base_url, bridge.device_code)
    result["reply_counts"] = agent.rlog.stats()
    assert not store.refresh.called
    return result


if __name__ == "__main__":
    with redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()):
        result = run(Path(sys.argv[1]), sys.argv[2])
    print(json.dumps(result))
