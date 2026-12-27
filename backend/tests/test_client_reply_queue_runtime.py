"""Exercise orchestration with real isolated ledgers and no Windows input."""
import sqlite3
from contextlib import closing
from unittest.mock import MagicMock
import pytest
from tests.agent_loader import load_autopilot, load_reply_store, stub_text_readback

CID="S:self_peer"
CFG={"cooldown":0,"reply_first":"1","reply_next":"2","brain":{"mode":"agent"}}


@pytest.fixture
def runtime(tmp_path,monkeypatch):
    agent=load_autopilot()
    records=load_reply_store(tmp_path/"queue.db")
    records.queue_context("self","run")
    agent.rlog=records
    stub_text_readback(agent,monkeypatch)
    monkeypatch.setattr(agent,"refresh_store",MagicMock())
    monkeypatch.setattr(agent,"_is_first_contact",lambda cid,seen:False)
    monkeypatch.setattr(agent,"_recipient_account",lambda store:"self")
    store=MagicMock()
    store.self_id.return_value="self";store.messages.return_value=[];store.data_dir=tmp_path
    store.contacts.return_value = {"peer": "Customer", "other": "Other"}
    store.sessions.return_value = [{"id": CID, "name": "Customer"}, {"id": "S:self_other", "name": "Other"}]
    with closing(sqlite3.connect(tmp_path / "user.db")) as database:
        database.execute("CREATE TABLE external_user_relation_v3(user_id,real_remarks,remarks)")
    store._conn.side_effect = lambda name: sqlite3.connect(tmp_path / name) if name == "user.db" else None
    agent._brain=MagicMock()
    agent._brain.plan_identity.return_value={"provider":"agent","version":1}
    agent._brain.chat.return_value={"ok":True,"reply":"回复","parts":["回复"],"medias":[],"scene":"Agent","trace_id":"trace-test"}
    agent.core_send.send.return_value={"ok":True,"conversation_id":CID,"detail":"sent"}
    agent._last_reply_at=0
    records.record_incoming({"id":"1","conv_id":CID,"conv_name":"Customer","text":"工作怎么样","type":2,"time":100})
    return agent,store


def operation(agent,action):
    row=agent.rlog.queue_snapshot("self")["items"][0]
    return {"id":"operator-"+action,"account_id":"self","epoch":"run","conv_id":CID,
            "version":row["version"],"created_at":agent.time.time()*1000,"action":action}


def test_pause_while_generating_then_resume_reuses_the_complete_plan(runtime):
    agent,store=runtime
    response=agent._brain.chat.return_value
    def generate(*args,**kwargs):
        assert agent.rlog.apply_queue_control(operation(agent,"pause"),"self","run")["status"]=="applied"
        return response
    agent._brain.chat.side_effect=generate
    assert agent.drain(store,CFG)["sent"]==0
    agent.core_send.send.assert_not_called()
    assert agent.rlog.apply_queue_control(operation(agent,"resume"),"self","run")["status"]=="applied"
    agent._brain.chat.side_effect=None
    assert agent.drain(store,CFG)["sent"]==1
    agent._brain.chat.assert_called_once()


def test_definite_pre_enter_failure_retries_saved_plan_without_calling_model_again(runtime,monkeypatch):
    agent,store=runtime
    agent.core_send.send.return_value={"ok":False,"conversation_id":"","detail":"抢不到前台"}
    assert agent.drain(store,CFG)["failed"]==1
    assert agent.rlog.queue_snapshot("self")["items"][0]["state"]=="waiting"
    assert agent.drain(store,CFG)["sent"]==0
    now=agent.time.time()
    monkeypatch.setattr(agent.time,"time",lambda:now+31)
    agent.core_send.send.return_value={"ok":True,"conversation_id":CID,"detail":"sent"}
    assert agent.drain(store,CFG)["sent"]==1
    agent._brain.chat.assert_called_once()


def test_new_inbound_during_generation_vetoes_old_send(runtime):
    agent,store=runtime
    response=agent._brain.chat.return_value
    def generate(*args,**kwargs):
        agent.rlog.record_incoming({"id":"2","conv_id":CID,"conv_name":"Customer","text":"名字电话","type":2,"time":100})
        return response
    agent._brain.chat.side_effect=generate
    assert agent.drain(store,CFG)["sent"]==0
    agent.core_send.send.assert_not_called()
    assert agent.rlog.queue_snapshot("self")["items"][0]["message_id"]=="2"


def test_read_only_dispatch_veto_works_with_recipient_guard_disabled(runtime):
    agent,store=runtime
    agent._guard_recipient=False;agent._recipient_binding_enabled=False
    evidence={}
    def sequence(*args,**kwargs):
        kwargs["log"]("步骤0 前台就位、窗口可见")
        kwargs["log"]("步骤3 输入框校验通过")
        raise AssertionError("the veto must stop before this point")
    agent.core_send.send.side_effect=sequence
    status,_,_=agent._send_text(store,"Customer",CID,"回复",route="auto",log_fn=lambda _:None,
                              dispatch_guard=lambda:False,evidence=evidence)
    assert status=="blocked";assert evidence["unsent"]


def test_queue_sync_applies_pause_without_a_usable_desktop(runtime):
    agent,store=runtime
    bridge=MagicMock();bridge.device_code="device"
    heartbeat=agent.RuntimeHeartbeat(bridge)
    heartbeat.observe("offline","self","desktop_unavailable")
    command=operation(agent,"pause");command["epoch"]=heartbeat.queue_epoch
    bridge._request.return_value={"controls":[command]}
    heartbeat.sync_queue()
    assert agent.rlog.queue_snapshot("self")["items"][0]["state"]=="paused"
    bridge._request.return_value={"controls":[]};heartbeat.sync_queue()
    payload=bridge._request.call_args.args[2]
    assert payload["receipts"][0]["status"]=="applied"
    agent.core_send.send.assert_not_called()


def test_expired_or_changed_plan_holds_without_regenerating(runtime):
    agent,store=runtime
    response=agent._brain.chat.return_value
    def generate(*args,**kwargs):
        agent.rlog.apply_queue_control(operation(agent,"pause"),"self","run")
        return response
    agent._brain.chat.side_effect=generate;agent.drain(store,CFG)
    agent.rlog.apply_queue_control(operation(agent,"resume"),"self","run")
    agent._brain.plan_identity.return_value={"provider":"agent","version":2}
    agent._brain.chat.side_effect=None
    assert agent.drain(store,CFG)["blocked"]==1
    agent.core_send.send.assert_not_called()
    agent._brain.chat.assert_called_once()


def test_flow_cannot_start_or_consume_inbound_after_operator_pause(runtime):
    agent,store=runtime
    agent.rlog.apply_queue_control(operation(agent,"pause"),"self","run")
    prepare=MagicMock();agent._run_flow=MagicMock()
    result=agent._run_queued_flow(store,CFG,CID,"Customer",{}, "1",prepare=prepare,node_key="entry")
    assert result=="queue-paused"
    prepare.assert_not_called();agent._run_flow.assert_not_called()


def test_flow_marks_execution_before_preparing_and_rejects_late_pause(runtime):
    agent,store=runtime
    command=operation(agent,"pause")
    def prepare():
        assert agent.rlog.queue_snapshot("self")["items"][0]["state"]=="sending"
        assert agent.rlog.apply_queue_control(command,"self","run")["status"]=="rejected"
    agent._run_flow=MagicMock(return_value="awaiting")
    assert agent._run_queued_flow(store,CFG,CID,"Customer",{},"1",prepare=prepare,node_key="entry")=="awaiting"


def test_prioritized_pause_does_not_starve_another_customer(runtime):
    agent,store=runtime
    agent.rlog.apply_queue_control(operation(agent,"top"),"self","run")
    agent.rlog.apply_queue_control(operation(agent,"pause"),"self","run")
    other="S:self_other"
    agent.rlog.record_incoming({"id":"2","conv_id":other,"conv_name":"Other","text":"你好","type":2,"time":101})
    agent.core_send.send.return_value={"ok":True,"conversation_id":other,"detail":"sent"}
    assert agent.drain(store,CFG)["sent"]==1
    assert agent.core_send.send.call_args.kwargs["expect_id"]==other


def test_long_queue_yields_only_between_complete_rounds(runtime,monkeypatch):
    agent,store=runtime
    agent.rlog.record_incoming({"id":"2","conv_id":"S:self_other","conv_name":"Other","text":"你好","type":2,"time":101})
    clock=agent.time.time()
    monkeypatch.setattr(agent.time,"time",lambda:clock)
    def delivered(*args,**kwargs):
        monkeypatch.setattr(agent.time,"time",lambda:clock+21)
        return {"ok":True,"conversation_id":CID,"detail":"sent"}
    agent.core_send.send.side_effect=delivered
    assert agent.drain(store,CFG)["sent"]==1
    assert agent.rlog.pending()[0]["conv_id"]=="S:self_other"


def configure_opening_runtime(runtime, monkeypatch):
    agent, store = runtime
    monkeypatch.setattr(agent, "_fresh_cursors", lambda *_: {CID: (1, 2, 1)})
    store.messages.return_value = [{"id":"1","time":100,"sender_id":"peer","type":2,"text":"工作怎么样"}]
    monkeypatch.setattr(agent, "_is_first_contact", lambda *args: True)
    monkeypatch.setattr(agent, "_flow_store", lambda: None)
    monkeypatch.setattr(agent, "_load_flow", lambda: None)
    monkeypatch.setattr(agent, "_save_greeted", lambda *args: None)
    monkeypatch.setattr(agent.time, "sleep", lambda *args: None)
    agent._brain.opening_state.return_value = {"ok":True,"sent":False}
    agent._brain.opening.return_value = {"ok":True,"items":[{"seq":1,"kind":"text","content":"招聘开场","delay_ms":0}]}
    return agent, store


def prepare_opening_review(runtime, monkeypatch):
    agent, store = configure_opening_runtime(runtime, monkeypatch)
    agent.rlog.mark_held("1", CID, agent.rlog._OPENING_FAILED_HOLD, "开场")
    command = operation(agent, "review_opening")
    command.update(operator_id=1, verified_unsent=True, review_note="已核对本轮无出站")
    assert agent.rlog.apply_queue_control(command, "self", "run")["status"] == "applied"
    return agent, store


def test_real_opening_failure_exposes_review_then_recovers_through_original_sender(runtime, monkeypatch):
    agent, store = configure_opening_runtime(runtime, monkeypatch)
    agent.core_send.send.return_value = {"ok":False,"conversation_id":"","detail":"抢不到前台"}
    assert agent.drain(store, CFG)["sent"] == 0
    with agent.rlog._welcome_conn() as con:
        row = con.execute("SELECT scene,status FROM reply_log WHERE conv_id=? AND message_id='1'", (CID,)).fetchone()
        assert row["scene"] == "开场" and row["status"] == "held"
    assert agent.rlog.queue_snapshot("self")["items"][0]["can_review_opening"]
    command = operation(agent, "review_opening")
    command.update(operator_id=1, verified_unsent=True, review_note="已核对失败发生在输入前，本轮无出站")
    assert agent.rlog.apply_queue_control(command, "self", "run")["status"] == "applied"
    agent.core_send.send.reset_mock()
    agent.core_send.send.return_value = {"ok":True,"conversation_id":CID,"detail":"sent"}
    assert agent.drain(store, CFG)["sent"] == 1
    assert [call.args[2] for call in agent.core_send.send.call_args_list] == ["招聘开场", "回复"]
    assert agent.rlog.queue_snapshot("self")["total"] == 0


def test_reviewed_hold_runs_original_opening_then_answers_current_question(runtime,monkeypatch):
    agent, store = prepare_opening_review(runtime, monkeypatch)
    assert agent.drain(store, CFG)["sent"] == 1
    assert [call.args[2] for call in agent.core_send.send.call_args_list] == ["招聘开场", "回复"]
    assert agent.rlog.queue_snapshot("self")["total"] == 0


@pytest.mark.parametrize("change", ["outbound", "new_inbound", "unreadable", "wrong_account", "expired", "changed_body"])
def test_reviewed_opening_never_sends_when_source_changed(runtime,monkeypatch,change):
    agent, store = prepare_opening_review(runtime, monkeypatch)
    if change == "outbound":
        store.messages.return_value.append({"id":"2","time":101,"sender_id":"self","type":2,"text":"人工已答复"})
    elif change == "new_inbound":
        store.messages.return_value.append({"id":"2","time":100,"sender_id":"peer","type":2,"text":"新问题"})
    elif change == "unreadable": store.messages.side_effect = OSError("unavailable")
    elif change == "wrong_account": store.self_id.return_value = "different"
    elif change == "changed_body": store.messages.return_value[0]["text"] = "已变化"
    else:
        now=agent.time.time();monkeypatch.setattr(agent.time,"time",lambda:now+901)
    agent.drain(store, CFG)
    agent.core_send.send.assert_not_called()


def test_manual_takeover_still_blocks_reviewed_opening(runtime,monkeypatch):
    agent, store = prepare_opening_review(runtime, monkeypatch)
    monkeypatch.setattr(agent.remote_cfg,"takeover_sessions",lambda:{CID})
    agent.drain(store, CFG)
    agent.core_send.send.assert_not_called()


def test_inbound_arriving_at_opening_dispatch_vetoes_before_enter(runtime,monkeypatch):
    agent, store = prepare_opening_review(runtime, monkeypatch)
    def send(*args, **kwargs):
        store.messages.return_value.append({"id":"2","time":101,"sender_id":"peer","type":2,"text":"等等"})
        kwargs["log"]("步骤0 前台就位、窗口可见")
        raise AssertionError("dispatch must be vetoed")
    agent.core_send.send.side_effect = send
    assert agent.drain(store,CFG)["sent"] == 0
    assert agent.rlog.queue_snapshot("self")["items"][0]["state"] == "held"
