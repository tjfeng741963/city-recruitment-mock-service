"""Recovery must recheck each Dify reply part without mistaking its own output for a manual reply."""

import time
from unittest.mock import MagicMock

import pytest

from tests.test_autopilot_missing_contact import ACCOUNT, CID, CFG, client, message


@pytest.mark.parametrize("interruption", [None, "new_message", "manual_reply", "takeover"])
def test_recovered_dify_multipart_checks_first_send_and_later_inbound(client, monkeypatch, tmp_path, interruption):
    agent, store, ledger = client
    stamp = int(time.time()) - 10
    inbound = message(1, stamp, text="岗位还有吗")
    store.add(inbound)
    assert ledger.record_incoming(inbound)
    assert ledger.mark_recipient_blocked(1, CID, agent._RECIPIENT_ALIAS_MISSING)
    brain = MagicMock(reply_provider="dify")
    brain.flow.return_value = {"nodes": []}
    brain.chat.return_value = {"ok": True, "reply": "第一段", "plan": [
        {"type": "text", "content": "第一段", "delay_ms": 0},
        {"type": "text", "content": "第二段", "delay_ms": 0},
    ]}
    sent, takeovers = [], set()

    def send(_store, _name, _cid, body, *, dispatch_guard, evidence, **kwargs):
        if not dispatch_guard():
            evidence["deferred"] = "round_changed"
            return "blocked", "来信、账号或回复配置已变化", ""
        sent.append(body)
        store.add(message(10 + len(sent), stamp + len(sent), sender=ACCOUNT, text=body))
        if len(sent) == 1 and interruption == "new_message":
            store.add(message(20, stamp + 2, text="新的问题"))
        if len(sent) == 1 and interruption == "manual_reply":
            store.add(message(20, stamp + 2, sender=ACCOUNT, text="人工回复"))
        if len(sent) == 1 and interruption == "takeover":
            takeovers.add(CID)
        return "sent", "confirmed", str(10 + len(sent))

    monkeypatch.setattr(agent, "_brain", brain)
    monkeypatch.setattr(agent, "_flow_state", agent.flow_state_mod.FlowState(tmp_path / "flow.db"))
    monkeypatch.setattr(agent, "find_data_dir", lambda: tmp_path)
    monkeypatch.setattr(agent, "GREET_STATE", tmp_path / ".greeted.json")
    monkeypatch.setattr(agent, "_send_text", send)
    monkeypatch.setattr(agent.remote_cfg, "takeover_sessions", lambda: takeovers)
    monkeypatch.setattr(agent.remote_cfg, "abandoned_sessions", set)
    agent._save_greeted({CID})

    agent.drain(store, {**CFG, "cooldown": 0})

    assert sent == (["第一段", "第二段"] if interruption is None else ["第一段"])
