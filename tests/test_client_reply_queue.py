"""Persisted operator controls without loading Windows or producing desktop input."""
import sys
import time
from uuid import uuid4
from pathlib import Path
from concurrent.futures import ThreadPoolExecutor
import pytest
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "agent"))
import reply_store as q

ACCOUNT, EPOCH, CID = "self", "run-1", "S:self_peer"


@pytest.fixture(autouse=True)
def queue_db(tmp_path, monkeypatch):
    monkeypatch.setattr(q, "DB_PATH", tmp_path / "queue.db")
    q.init()
    q.queue_context(ACCOUNT, EPOCH)
    yield
    q.queue_context("", "")


def add(mid="1", cid=CID, text="你好", stamp=100):
    q.record_incoming({"id":mid,"conv_id":cid,"conv_name":"测试客户","text":text,"type":2,"time":stamp})


def test_delivery_steps_survive_restarts_and_confirm_only_once():
    add()
    parts = [{"kind": "text", "body": "招聘信息"}, {"kind": "location", "card": {"name": "面试点"}}]
    assert q.stage_reply_delivery(ACCOUNT, CID, "1", "config", "trace", "Agent", parts)
    assert q.begin_delivery_part(ACCOUNT, CID, "1", 0, 150)
    q.init()
    record, = q.active_reply_deliveries(ACCOUNT)
    assert (record["step"], record["started_at"], record["receipts"]) == (0, 150, [])
    assert not q.begin_delivery_part(ACCOUNT, CID, "1", 0, 151)
    assert q.confirm_delivery_part(ACCOUNT, CID, "1", 0, CID + ":61")
    assert not q.confirm_delivery_part(ACCOUNT, CID, "1", 0, CID + ":61")
    assert q.recent(1)[0]["status"] == "unknown"
    assert q.begin_delivery_part(ACCOUNT, CID, "1", 1, 170)
    assert q.confirm_delivery_part(ACCOUNT, CID, "1", 1, CID + ":62")
    assert q.active_reply_deliveries(ACCOUNT) == []
    assert q.recent(1)[0]["last_step"] == "sent-confirmed"


def test_delivery_retry_only_releases_the_current_step():
    add()
    parts = [{"kind": "text", "body": "第一段"}, {"kind": "text", "body": "第二段"}]
    assert q.stage_reply_delivery(ACCOUNT, CID, "1", "config", "trace", "Agent", parts)
    assert q.begin_delivery_part(ACCOUNT, CID, "1", 0, 150)
    assert not q.defer_delivery_part(ACCOUNT, CID, "1", 1, 180, "前台暂不可用")
    assert q.defer_delivery_part(ACCOUNT, CID, "1", 0, 180, "前台暂不可用")
    record, = q.active_reply_deliveries(ACCOUNT)
    assert (record["started_at"], record["retry_at"], record["receipts"]) == (0, 180, [])
    assert not q.begin_delivery_part(ACCOUNT, CID, "1", 0, 179)
    assert q.begin_delivery_part(ACCOUNT, CID, "1", 0, 180)
    q.close_reply_delivery(ACCOUNT, CID, "1", "客户发了新的消息", superseded=True)
    assert q.recent(1)[0]["status"] == "skipped"
    assert q.active_reply_deliveries(ACCOUNT) == []


def test_delivery_preflight_wait_does_not_spend_retry_budget():
    add()
    parts = [{"kind": "text", "body": "回复"}]
    assert q.stage_reply_delivery(ACCOUNT, CID, "1", "config", "trace", "Agent", parts)
    for tick in (150, 180, 210, 240):
        assert q.begin_delivery_part(ACCOUNT, CID, "1", 0, tick)
        assert q.defer_delivery_part(ACCOUNT, CID, "1", 0, tick + 30, "桌面暂不可用", count_failure=False)
    record, = q.active_reply_deliveries(ACCOUNT)
    assert (record["retries"], record["started_at"], record["retry_at"]) == (0, 0, 270)


def test_catchup_queues_only_current_unsent_turn_with_audit():
    add("10", stamp=100)
    q.mark_held("10", CID, "消息已超过自动恢复时限，请人工核对")
    add("11", stamp=120)
    q.mark_held("11", CID, "消息已超过自动恢复时限，请人工核对")
    assert [item["message_id"] for item in q.catchup_candidates(ACCOUNT, 90)] == ["11"]
    assert not q.queue_catchup(ACCOUNT, CID, "10", 90)
    assert q.queue_catchup(ACCOUNT, CID, "11", 90)
    assert not q.queue_catchup(ACCOUNT, CID, "11", 90)
    assert q.hold_before(150) == 0
    assert q.pending()[0]["last_step"] == "catchup-queued"
    assert q.recent_reply_recoveries()[0]["operator"] == "自动补回"


def test_catchup_can_recheck_a_finished_pre_send_search_failure():
    add("11", stamp=120)
    q.mark_held("11", CID, "搜索词过短（2 个 ASCII 字符），企微搜索会命中多个联系人，改人工处理")
    assert q.queue_reply_recovery(CID, "11", reason="旧版补回", operator="operator") == "queued"
    q.mark_held("11", CID, "搜索词过短（2 个 ASCII 字符），企微搜索会命中多个联系人，改人工处理")
    assert q.recent_reply_recoveries()[0]["outcome"] == "held"

    assert [row["message_id"] for row in q.catchup_candidates(ACCOUNT, 90)] == ["11"]
    assert q.queue_catchup(ACCOUNT, CID, "11", 90)
    assert q.pending()[0]["last_step"] == "catchup-queued"

    q.mark_held("11", CID, "发送前无法核对企微当前会话，已保留待回复记录")
    assert q.catchup_candidates(ACCOUNT, 90) == []


def test_catchup_cannot_revive_legacy_search_hold_after_unknown_delivery():
    add("11", stamp=120)
    q.mark_held("11", CID, "搜索词过短（2 个 ASCII 字符），企微搜索会命中多个联系人，改人工处理")
    assert q.queue_reply_recovery(CID, "11", reason="旧版补回", operator="operator") == "queued"
    q.mark_unknown("11", CID, "发送结果不明")
    q.mark_held("11", CID, "搜索词过短（2 个 ASCII 字符），企微搜索会命中多个联系人，改人工处理")

    assert q.catchup_candidates(ACCOUNT, 90) == []
    assert not q.queue_catchup(ACCOUNT, CID, "11", 90)


def test_old_stall_without_send_attempt_can_be_rechecked():
    add("11", stamp=120)
    q.mark_held("11", CID, "一分钟内多次尝试仍未发出，已标记异常，待人工核对")
    assert [row["message_id"] for row in q.catchup_candidates(ACCOUNT, 90)] == ["11"]
    assert q.queue_catchup(ACCOUNT, CID, "11", 90)
    q.mark_held("11", CID, "一分钟内多次尝试仍未发出，已标记异常，待人工核对")
    assert not q.queue_catchup(ACCOUNT, CID, "11", 90)


def test_old_stall_did_not_consume_a_recovery_that_never_reached_send():
    add("11", stamp=120)
    q.mark_held("11", CID, q._TITLE_FAILURE)
    assert q.queue_catchup(ACCOUNT, CID, "11", 90)
    q.mark_held("11", CID, q.LEGACY_SEND_STALLED)

    assert [row["message_id"] for row in q.catchup_candidates(ACCOUNT, 90)] == ["11"]
    assert q.queue_catchup(ACCOUNT, CID, "11", 90)
    q.mark_held("11", CID, q.LEGACY_SEND_STALLED)
    assert q.catchup_candidates(ACCOUNT, 90) == []


def test_old_stall_recovery_still_requires_an_unanswered_turn():
    add("11", stamp=120)
    q.mark_held("11", CID, q._TITLE_FAILURE)
    assert q.queue_catchup(ACCOUNT, CID, "11", 90)
    q.mark_held("11", CID, q.LEGACY_SEND_STALLED)
    add("12", stamp=125)

    assert not q.queue_catchup(ACCOUNT, CID, "11", 90)


@pytest.mark.parametrize("failure", ["title", "binding", "missing_name"])
def test_old_stall_recovery_stops_after_conflicting_recipient_evidence(failure):
    add("11", stamp=120)
    q.mark_held("11", CID, q._TITLE_FAILURE)
    assert q.queue_catchup(ACCOUNT, CID, "11", 90)
    q.mark_held("11", CID, q.LEGACY_SEND_STALLED)
    assert q.queue_catchup(ACCOUNT, CID, "11", 90)
    if failure == "title":
        q.mark_held("11", CID, q._TITLE_FAILURE)
    elif failure == "binding":
        assert q.mark_recipient_blocked("11", CID, q._TITLE_FAILURE)
    else:
        q.mark_skipped("11", CID, "会话没有可搜索的名字")

    assert q.recipient_blocked(CID, title_retry=True) is None
    assert q.recipient_blocked(CID) is None
    assert not q.restore_recipient_blocked(CID, "11", conv_name="测试客户", cutoff=90,
                                           outbound_at=0, title_retry=failure == "title",
                                           missing_name=failure == "missing_name")


def test_catchup_cannot_revive_after_uncertain_attempt_or_operator_pause():
    add("11", stamp=120)
    pause = cmd()
    assert q.apply_queue_control(pause, ACCOUNT, EPOCH)["status"] == "applied"
    q.mark_held("11", CID, "消息已超过自动恢复时限，请人工核对")
    assert not q.queue_catchup(ACCOUNT, CID, "11", 90)
    add("20", "S:self_other", stamp=150)
    q.mark_held("20", "S:self_other", "消息已超过自动恢复时限，请人工核对")
    add("19", "S:self_other", stamp=149)
    q.mark_unknown("19", "S:self_other", "发送状态未知")
    assert q.catchup_candidates(ACCOUNT, 90) == []


def cmd(action="pause", **extra):
    row=q.queue_snapshot(ACCOUNT)["items"][0]
    return {"id":str(uuid4()),"account_id":ACCOUNT,"epoch":EPOCH,"conv_id":row["conv_id"],
            "version":row["version"],"action":action,"created_at":time.time()*1000,**extra}


def test_pause_during_generation_prevents_send_and_resume_survives_db_reopen():
    add();assert q.queue_generating(CID,"1")
    assert q.queue_snapshot(ACCOUNT)["items"][0]["state"]=="generating"
    operation=cmd()
    assert q.apply_queue_control(operation,ACCOUNT,EPOCH)["status"]=="applied"
    assert not q.begin_reply_attempt("1",CID,"Agent","回复")
    assert not q.pending()
    q.init()
    assert q.queue_snapshot(ACCOUNT)["items"][0]["state"]=="paused"
    assert q.apply_queue_control(cmd("resume"),ACCOUNT,EPOCH)["status"]=="applied"
    assert q.begin_reply_attempt("1",CID,"Agent","回复")


def test_old_control_cannot_skip_a_new_inbound_even_in_the_same_second():
    add();operation=cmd("skip")
    add("2",text="1")
    assert q.apply_queue_control(operation,ACCOUNT,EPOCH)["status"]=="expired"
    assert len(q.pending())==2


def test_skip_consumes_this_batch_only_and_does_not_blacklist_contact():
    add();add("2",stamp=101)
    assert q.apply_queue_control(cmd("skip"),ACCOUNT,EPOCH)["status"]=="applied"
    assert not q.pending()
    add("3",stamp=102)
    assert q.queue_permitted(CID,"3")
    assert q.queue_snapshot(ACCOUNT)["items"][0]["count"]==1


@pytest.mark.parametrize("state",["unknown","held","sending"])
def test_unknown_held_and_sending_cannot_be_resumed_or_skipped(state):
    add();operation=cmd("skip")
    if state=="held":q.mark_held("1",CID,"核对")
    elif state=="unknown":q.mark_unknown("1",CID,"结果未知")
    else:assert q.begin_reply_attempt("1",CID,"Agent","回复")
    assert q.apply_queue_control(operation,ACCOUNT,EPOCH)["status"]=="rejected"
    assert q.apply_queue_control(cmd("resume"),ACCOUNT,EPOCH)["status"]=="rejected"


def test_reconcile_reports_exact_unsent_history_without_authorizing_dispatch():
    add(stamp=int(time.time()) - 60)
    assert q.mark_recipient_blocked("1", CID, q.RECIPIENT_ALIAS_MISSING)
    operation = cmd("reconcile_reply", operator_id=7)
    assert q.apply_queue_control(operation, ACCOUNT, EPOCH)["status"] == "rejected"
    assert not q.pending()
    operation = cmd("reconcile_reply", operator_id=7)
    result = q.apply_queue_control(operation, ACCOUNT, EPOCH, reconcile=lambda row: (row["message_id"] == "1", ""))
    assert result["status"] == "rejected"
    assert "原私聊记录未见回复" in result["reason"]
    assert "不能确认企微当前打开的私聊" in result["reason"]
    assert not q.pending()
    assert q.queue_snapshot(ACCOUNT)["items"][0]["state"] == "held"
    assert q.apply_queue_control(operation, ACCOUNT, EPOCH) == result
    assert not q.recent_reply_recoveries()


def test_reconcile_allows_queue_writes_during_evidence_read_and_rechecks_version():
    stamp = int(time.time()) - 60
    add(stamp=stamp)
    assert q.mark_recipient_blocked("1", CID, q.RECIPIENT_ALIAS_MISSING)
    operation = cmd("reconcile_reply", operator_id=7)

    def now_superseded(_row):
        # A different connection can insert a new message while history is being read.
        add("2", stamp=stamp)
        return True, ""

    assert q.apply_queue_control(operation, ACCOUNT, EPOCH, reconcile=now_superseded)["status"] == "expired"
    assert [row["message_id"] for row in q.pending()] == ["2"]
    assert not q.recent_reply_recoveries()


@pytest.mark.parametrize("case", ["unknown", "in_flight", "operator_paused", "partial", "already_sent", "generic_hold", "past_cutoff"])
def test_reconcile_keeps_ambiguous_or_protected_states(case):
    stamp = int(time.time()) - (25 * 3600 if case == "past_cutoff" else 60)
    add(stamp=stamp)
    if case == "operator_paused":
        assert q.apply_queue_control(cmd(), ACCOUNT, EPOCH)["status"] == "applied"
    assert q.mark_recipient_blocked("1", CID, q.RECIPIENT_ALIAS_MISSING)
    operation = cmd("reconcile_reply", operator_id=7)
    if case == "unknown":
        q.mark_unknown("1", CID, "结果未知")
    elif case == "in_flight":
        with q._conn() as conn:
            conn.execute("UPDATE reply_log SET last_step='sending' WHERE message_id='1'")
    elif case == "partial":
        with q._conn() as conn:
            conn.execute("UPDATE reply_log SET status='unknown',last_step='partial' WHERE message_id='1'")
    elif case == "already_sent":
        q.mark_sent("1", CID, "Agent", "回复", verified=True)
    elif case == "generic_hold":
        q.mark_held("1", CID, "发送结果未知，重试超时")

    def must_not_check(row):
        pytest.fail(f"automation attempted to authorize a protected turn: {row['last_step']}")

    result = q.apply_queue_control(operation, ACCOUNT, EPOCH, reconcile=must_not_check)
    assert result["status"] == ("expired" if case == "already_sent" else "rejected")
    assert not q.pending(include_failed=False)
    assert not q.recent_reply_recoveries()


def test_receipts_are_idempotent_after_restarting_runtime():
    add();operation=cmd()
    first=q.apply_queue_control(operation,ACCOUNT,EPOCH)
    assert q.apply_queue_control(operation,ACCOUNT,EPOCH)==first
    assert q.queue_receipts(ACCOUNT,EPOCH)==[first]
    q.queue_context(ACCOUNT,"new-run")
    operation=cmd("resume",epoch=EPOCH)
    assert q.apply_queue_control(operation,ACCOUNT,"new-run")["status"]=="expired"


def test_account_isolation_and_control_expiration():
    add();add("other",cid="S:other_peer")
    assert q.queue_snapshot(ACCOUNT)["total"]==1
    operation=cmd(account_id="other")
    assert q.apply_queue_control(operation,ACCOUNT,EPOCH)["status"]=="expired"
    assert q.apply_queue_control(cmd(created_at=(time.time()-121)*1000),ACCOUNT,EPOCH)["status"]=="expired"


def test_priority_applies_to_actual_pending_order_and_repeated_top_is_stable():
    add();add("2",cid="S:self_second",stamp=101)
    row=q.queue_snapshot(ACCOUNT)["items"][1]
    operation=cmd("top",conv_id=row["conv_id"],version=row["version"])
    assert q.apply_queue_control(operation,ACCOUNT,EPOCH)["status"]=="applied"
    assert q.pending()[0]["conv_id"]==row["conv_id"]
    priority=q.queue_snapshot(ACCOUNT)["items"][0]["priority"]
    q.apply_queue_control(cmd("top"),ACCOUNT,EPOCH)
    assert q.queue_snapshot(ACCOUNT)["items"][0]["priority"]==priority


def test_pause_cannot_win_after_send_claim_wins_atomic_competition():
    add();operation=cmd()
    with ThreadPoolExecutor(max_workers=2) as pool:
        send=pool.submit(q.begin_reply_attempt,"1",CID,"Agent","回复")
        control=pool.submit(q.apply_queue_control,operation,ACCOUNT,EPOCH)
    sending=send.result();applied=control.result()["status"]=="applied"
    assert sending != applied


def test_paused_rows_do_not_hide_other_pending_rows_behind_limit():
    add();q.apply_queue_control(cmd(),ACCOUNT,EPOCH)
    add("2",cid="S:self_second",stamp=101)
    assert q.pending(limit=1)[0]["message_id"]=="2"
    assert q.queue_snapshot(ACCOUNT)["executable"]==1
    assert q.queue_contact_blocked(CID)


def test_new_inbound_invalidates_only_the_old_round_pause():
    add();q.apply_queue_control(cmd(),ACCOUNT,EPOCH)
    add("2",stamp=101)
    assert q.queue_permitted(CID,"2")
    assert not q.queue_permitted(CID,"1")


def test_sending_remains_visible_when_a_new_message_arrives():
    add();assert q.begin_reply_attempt("1",CID,"Agent","回复")
    add("2",stamp=101)
    assert q.queue_snapshot(ACCOUNT)["items"][0]["state"]=="sending"
    q.mark_sent("1",CID,"Agent","回复",verified=True)
    assert q.queue_snapshot(ACCOUNT)["items"][0]["message_id"]=="2"


def test_self_conversation_never_enters_the_queue_snapshot():
    """自己的会话不算单聊：上报后服务端整包快照会被判「队列项无效」。

    旧实现只看 `S:<自己>_` 前缀，把 `S:self_self`（文件传输/自己的聊天）当成
    客户会话上报，服务端 `directRecipientPeer` 明确排除 peer == account，
    于是队列同步恒 409、网页队列永远为空、暂停/恢复全部失效。
    """
    add("1",cid="S:self_self");add("2",cid="S:self_peer",stamp=101)
    assert q._queue_direct(ACCOUNT,"S:self_peer")
    assert not q._queue_direct(ACCOUNT,"S:self_self")
    assert not q._queue_direct(ACCOUNT,"S:other_peer")
    assert not q._queue_direct("","S:self_peer")
    convs=[row["conv_id"] for row in q.queue_snapshot(ACCOUNT)["items"]]
    assert convs==["S:self_peer"]


def test_self_conversation_stays_out_when_it_has_the_latest_message():
    add("1",cid="S:self_peer")
    add("9",cid="S:self_self",stamp=999)
    assert q.queue_snapshot(ACCOUNT)["total"]==1


def test_complete_plan_keeps_trace_parts_media_card_and_is_never_replayed_after_attempt():
    add()
    plan={"ok":True,"trace_id":"trace","reply":"一","parts":["一","二"],"medias":[["image","a.png"]],
          "plan":[{"type":"text","content":"一","delay_ms":0},{"type":"image","name":"a.png","delay_ms":1000}],
          "location_card":{"lat":23.1,"lng":113.1,"name":"面试点"}}
    q.save_reply_plan(CID,"1","config",plan)
    assert q.load_reply_plan(CID,"1","config")==plan
    assert q.begin_reply_attempt("1",CID,"Agent","一")
    with pytest.raises(ValueError,match="发送尝试"):q.load_reply_plan(CID,"1","config")
    q.mark_unknown("1",CID,"请核对")
    q.retry_unsent_plan(CID,"1")
    with pytest.raises(ValueError):q.load_reply_plan(CID,"1","config")


def test_saved_plan_expires_or_is_invalidated_by_configuration(monkeypatch):
    add();q.save_reply_plan(CID,"1","config",{"ok":True,"reply":"回复","parts":["回复"]})
    with pytest.raises(ValueError,match="配置"):q.load_reply_plan(CID,"1","new-config")
    now=time.time();monkeypatch.setattr(q.time,"time",lambda:now+601)
    with pytest.raises(ValueError,match="有效期"):q.load_reply_plan(CID,"1","config")


def test_same_second_wecom_message_ids_veto_stale_output():
    messages=[{"id":"2","time":100,"sender_id":"peer","text":"手机号"}]
    assert q.pick_newer_inbound(messages,100,"self","1")["message_id"]=="2"
    assert q.pick_newer_inbound(messages,100,"self","2") is None


def test_missing_or_changed_account_cannot_bypass_a_persisted_pause():
    add();q.apply_queue_control(cmd(),"self",EPOCH)
    q.queue_context("",EPOCH)
    assert not q.queue_permitted(CID,"1")
    assert not q.begin_reply_attempt("1",CID,"Agent","回复")
    assert not q.pending()
    q.queue_context("different","new-run")
    assert not q.begin_reply_attempt("1",CID,"Agent","回复")
    assert not q.pending()
    q.queue_context(ACCOUNT,"new-run")
    assert q.queue_snapshot(ACCOUNT)["items"][0]["state"]=="paused"


@pytest.mark.parametrize("old_state", ["held", "failed", "pending"])
def test_confirmed_later_reply_retires_older_unsent_queue_rows(old_state):
    add()
    if old_state == "held":
        q.mark_held("1", CID, "旧客户曾暂停")
    elif old_state == "failed":
        q.mark_failed("1", CID, "明确未发送")
    add("2", stamp=101)
    q.mark_sent("2", CID, "Agent", "已回复最新问题", verified=True)
    assert q.queue_snapshot(ACCOUNT)["total"] == 0
    assert not q.pending()
    assert not q.queue_contact_blocked(CID)


def test_a_later_confirmed_reply_does_not_silently_resolve_an_unknown_result():
    add(); q.mark_unknown("1", CID, "待核对")
    add("2", stamp=101); q.mark_sent("2", CID, "Agent", "新一轮回复", verified=True)
    assert q.queue_snapshot(ACCOUNT)["items"][0]["state"] == "unknown"


@pytest.mark.parametrize("scene,verified", [("开场", True), ("Agent", False)])
def test_opening_or_unverified_delivery_cannot_retire_unanswered_history(scene, verified):
    add(); q.mark_held("1", CID, "待核对")
    add("2", stamp=101); q.mark_sent("2", CID, scene, "文字", verified=verified)
    assert q.queue_snapshot(ACCOUNT)["items"][0]["message_id"] == "1"
    assert q.queue_contact_blocked(CID)


def held_opening(scene="开场"):
    add()
    assert q.begin_reply_attempt("1", CID, "开场")
    q.mark_held("1", CID, q._OPENING_FAILED_HOLD, scene)


def review_command(**extra):
    return cmd("review_opening", operator_id=7, verified_unsent=True, review_note="已核对企微记录无出站", **extra)


@pytest.mark.parametrize("scene", ["开场", None])
def test_reviewed_opening_retains_audit_and_merged_input_without_replaying_old_rows(scene):
    # None reproduces the old opening failure caller's omitted scene argument.
    held_opening(scene); add("2", text="工资怎么算", stamp=101)
    q.mark_held("2", CID, q._OPENING_FAILED_HOLD, scene)
    assert q.queue_snapshot(ACCOUNT)["items"][0]["can_review_opening"]
    operation = review_command()
    assert q.apply_queue_control(operation, ACCOUNT, EPOCH)["status"] == "applied"
    assert q.apply_queue_control(operation, ACCOUNT, EPOCH)["status"] == "applied"
    assert [r["message_id"] for r in q.pending()] == ["2"]
    assert "你好" in q.pending()[0]["dify_turn"]
    assert "工资怎么算" in q.pending()[0]["dify_turn"]
    review = q.opening_review(ACCOUNT, CID, "2")
    assert review["operator"] == "7" and review["cutoff"] == 100
    assert len(__import__('json').loads(review["before_json"])) == 2
    assert q.hold_before(time.time()) == 0
    q.init()
    assert q.pending()[0]["last_step"] == "opening-review-queued"
    q.mark_sent("2", CID, "Agent", "工资说明", verified=True)
    assert q.queue_snapshot(ACCOUNT)["total"] == 0


@pytest.mark.parametrize("scene", ["开场", None])
@pytest.mark.parametrize("blocker", ["unknown", "partial", "sent_opening", "welcome", "card", "other_hold"])
def test_review_cannot_override_unsafe_or_unrelated_history(blocker, scene):
    held_opening(scene)
    if blocker in ("unknown", "partial", "sent_opening", "other_hold"):
        add("other", stamp=99)
        if blocker == "unknown": q.mark_unknown("other", CID, "结果未知")
        elif blocker == "partial": q.mark_unknown("other", CID, "已确认1段", partial=True)
        elif blocker == "sent_opening": q.mark_sent("other", CID, "开场", "欢迎")
        else: q.mark_held("other", CID, "知识库失败")
    else:
        with q._welcome_conn() as con:
            if blocker == "welcome":
                con.execute("INSERT INTO welcome_deliveries(conv_id,trigger_id,state,updated_at) VALUES (?,?,'held',?)", (CID, "1", time.time()))
            else:
                q.stage_opening_card(CID, 2, "v", "outbound", time.time(), trigger_id="1")
    assert not q.queue_snapshot(ACCOUNT)["items"][0]["can_review_opening"]
    assert q.apply_queue_control(review_command(), ACCOUNT, EPOCH)["status"] == "rejected"


@pytest.mark.parametrize("scene,reason", [
    ("知识库", "知识库查询失败"), ("知识库", q._OPENING_FAILED_HOLD + "，其他原因"),
    ("Agent", q._OPENING_FAILED_HOLD),
])
def test_legacy_opening_compatibility_requires_exact_reason_and_known_scene(scene, reason):
    add(); q.mark_held("1", CID, reason, scene)
    assert not q.queue_snapshot(ACCOUNT)["items"][0]["can_review_opening"]
    assert q.apply_queue_control(review_command(), ACCOUNT, EPOCH)["status"] == "rejected"


def test_review_requires_explicit_attestation_and_new_inbound_invalidates_submission():
    held_opening()
    operation=review_command(); operation["verified_unsent"]=False
    assert q.apply_queue_control(operation, ACCOUNT, EPOCH)["status"] == "rejected"
    operation=review_command(); operation["review_note"]=""
    assert q.apply_queue_control(operation, ACCOUNT, EPOCH)["status"] == "rejected"
    operation=review_command(); add("2", stamp=101)
    assert q.apply_queue_control(operation, ACCOUNT, EPOCH)["status"] == "expired"


def test_new_inbound_after_review_cannot_be_consumed_by_reviewed_send():
    held_opening()
    assert q.apply_queue_control(review_command(), ACCOUNT, EPOCH)["status"] == "applied"
    add("2", stamp=101)
    assert not q.begin_reply_attempt("1", CID, "开场")
    assert q.queue_snapshot(ACCOUNT)["items"][0]["message_id"] == "2"
