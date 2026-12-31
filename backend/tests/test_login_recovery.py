"""Replay logout, stale account directories and QR requests without a desktop."""
from unittest.mock import MagicMock, call

import pytest

from tests.agent_loader import load_autopilot


@pytest.fixture
def client(tmp_path, monkeypatch):
    agent = load_autopilot()
    agent.ROOT = tmp_path
    agent.log = MagicMock()
    agent.login_qr = MagicMock()
    agent.login_refresh = MagicMock()
    agent.flush_manual_receipts = MagicMock()
    agent._hide_ghost_windows = MagicMock()
    agent._make_bridge = MagicMock()
    bridge = agent._make_bridge.return_value
    bridge.enabled = True
    bridge.timeout = 5
    bridge.fetch_config.return_value = {"recipient_bindings_account_id": "100001"}
    bridge.claim.return_value = None
    agent.RuntimeHeartbeat = MagicMock()
    agent.Store.return_value.data_dir = tmp_path / "100001" / "Data"
    agent.Store.return_value.self_id.return_value = "100001"
    agent.find_data_dir.return_value = agent.Store.return_value.data_dir
    for name in ("write_client_state", "refresh_store", "bootstrap", "scan_added_contacts",
                 "scan", "drain", "pump_safely", "_flow_tick", "_flow_report", "_flow_reconcile",
                 "wal_signature", "_check_reply_mode", "acquire_single_instance"):
        setattr(agent, name, MagicMock(return_value=True))
    agent._make_reporter = MagicMock(return_value=None)
    agent.remote_cfg = MagicMock()
    agent.time = MagicMock()
    agent.time.time.return_value = 10000
    monkeypatch.setattr(agent.sys, "argv", ["autopilot.py", "--watch", "--dry"])
    return agent


@pytest.mark.parametrize("pushed, result", [(True, "succeeded"), (False, "failed")])
def test_observe_mode_only_refreshes_login_and_reports_actual_upload(client, pushed, result):
    bridge = client._make_bridge.return_value
    bridge.claim.return_value = {"kind": "refresh_login_qr", "id": "qr", "lease_token": "lease"}
    client.login_refresh.click_now.return_value = True, "ready"
    push = client.login_qr.LoginQrPusher.return_value.push_now
    push.return_value = pushed
    client.pump_refresh_only({"dry_run": True}, bridge, "login_required")
    bridge.claim.assert_called_once_with(only="refresh_login_qr")
    push.assert_called_once()
    assert bridge.receipt.call_args.args[:3] == ("qr", "lease", result)
    client.flush_manual_receipts.assert_not_called()
    client._hide_ghost_windows.assert_not_called()
    client.core_send.send.assert_not_called()


@pytest.mark.parametrize("kind", ["message", "set_remark", "manual_attachment"])
def test_observe_never_processes_business_commands(client, kind):
    bridge = client._make_bridge.return_value
    bridge.claim.return_value = {"kind": kind, "id": "business", "lease_token": "lease"}
    for state in ("online", "unknown", "hidden", "login_required"):
        client.pump_commands(None, {"dry_run": True}, bridge=bridge, wecom_state=state)
    bridge.claim.assert_called_once_with(only="refresh_login_qr")
    bridge.receipt.assert_not_called()
    client.login_refresh.click_now.assert_not_called()
    client.core_send.send.assert_not_called()


def test_logout_waits_through_wrong_directory_and_resumes_only_original(client, tmp_path):
    store = client.Store.return_value
    other = tmp_path / "200002" / "Data"

    def states():
        yield "online"
        client.find_data_dir.return_value = other
        yield "login_required"
        yield "online"
        yield "login_required"
        assert client.scan.call_count == 1
        assert client.pump_safely.call_count == 1
        assert client._flow_reconcile.call_count == 1
        client.find_data_dir.return_value = store.data_dir
        yield "online"
        yield "online"
        raise KeyboardInterrupt

    client.detect_wecom_state = MagicMock(side_effect=states())
    assert client.main() == 0
    assert client.scan.call_count == 2
    assert client._flow_reconcile.call_count == 2
    assert client._make_bridge.return_value.claim.call_args_list == [call(only="refresh_login_qr")]
    observations = client.RuntimeHeartbeat.return_value.observe.call_args_list
    assert call("login_required", reason="wechat_login") in observations
    assert call("unknown", reason="identity_conflict", observed_account="200002") in observations
    assert client.write_client_state.call_args.args == ("stopped",)
    client.core_send.send.assert_not_called()


def test_cold_start_fails_closed_until_binding_known_and_account_matches(client, tmp_path):
    client.find_data_dir.return_value = tmp_path / "200002" / "Data"
    bridge = client._make_bridge.return_value
    bridge.fetch_config.side_effect = [None, {"recipient_bindings_account_id": "100001"}]
    client.detect_wecom_state = MagicMock(side_effect=["login_required", "online", "online", KeyboardInterrupt])
    assert client.main() == 0
    assert bridge.fetch_config.call_count == 2
    client.Store.assert_not_called()
    client.bootstrap.assert_not_called()
    client.scan.assert_not_called()
    assert client.write_client_state.call_args.args == ("stopped",)


def test_cold_start_rechecks_actual_identity_after_refresh(client):
    client.Store.return_value.self_id.return_value = "200002"
    client.detect_wecom_state = MagicMock(side_effect=["login_required", "online"])
    assert client.main() == client.ACCOUNT_SWITCH_EXIT_CODE
    client.bootstrap.assert_not_called()
    client._make_reporter.assert_not_called()
    client.scan.assert_not_called()


def test_switch_while_online_waits_for_full_original_id_even_if_tail_matches(client, tmp_path):
    store = client.Store.return_value

    def states():
        yield "online"
        client.find_data_dir.return_value = tmp_path / "990001" / "Data"
        yield "online"
        assert client.scan.call_count == 1
        assert client.drain.call_count == 1
        client.find_data_dir.return_value = store.data_dir
        yield "online"
        yield "online"
        raise KeyboardInterrupt

    client.detect_wecom_state = MagicMock(side_effect=states())
    assert client.main() == 0
    assert client.scan.call_count == 2
    assert client._flow_reconcile.call_count == 2
    client.RuntimeHeartbeat.return_value.observe.assert_any_call(
        "unknown", reason="identity_conflict", observed_account="990001")


def test_picker_preserves_scanning_and_reconciles_before_resuming(client, monkeypatch):
    monkeypatch.setattr(client.sys, "argv", ["autopilot.py", "--watch"])
    client._reply_desktop_active = MagicMock(return_value=True)
    client._reply_send_window_reason = MagicMock(return_value="recipient_picker_open")

    def states():
        yield "online"
        yield "online"
        assert client.scan.call_count == 2
        client.drain.assert_not_called()
        client._flow_tick.assert_not_called()
        client.pump_safely.assert_not_called()
        client._reply_send_window_reason.return_value = "ready"
        yield "online"
        raise KeyboardInterrupt

    client.detect_wecom_state = MagicMock(side_effect=states())
    assert client.main() == 0
    assert client._flow_reconcile.call_count == 2
    client.drain.assert_called_once()
    client.core_send.send.assert_not_called()
