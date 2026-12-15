"""回复历史记录（本地 SQLite）。

为什么不用 JSON：`handled` 只有一个布尔语义，发送失败也会被算作"处理过"，
导致消息静默丢失（Daylan 那条就是这么丢的）。这里把状态拆成 6 态：

    pending  已入队，还没发
    sent     发送成功
    failed   发送失败（保留 error，重启后可以补发）
    skipped  不该发（系统会话 / 搜索不到会话名）
    held     知识库失败/非文本，待人工检查后显式重新入队
    unknown  回车已按但回读解密库确认不了落点：结果不明。不自动重发
             （重发可能重复打扰客户），由 --retry-message 在核对后逐条重新入队

所有查询都以 message_id 做幂等键，重复扫描不会重复回复。
"""

from __future__ import annotations

import json
import hashlib
import re
import sqlite3
import time
import uuid
from contextlib import contextmanager
from math import isfinite
from pathlib import Path

DB_PATH = Path(__file__).resolve().parent / "reply_log.db"

# 幂等键是 (conv_id, message_id)，不是 message_id 单列。
# 企业微信的 message_id 是**按登录账号自增**的，换账号后同一个数字会表示
# 另一个会话的另一条消息。旧表把它设成全局 UNIQUE，实测导致 11 条消息被
# `INSERT OR IGNORE` 静默吞掉，客户一直等不到回复。
_REPLY_LOG_COLUMNS = (
    "id", "message_id", "conv_id", "conv_name", "in_text", "in_type",
    "msg_time", "scene", "reply_text", "status", "error", "created_at", "replied_at",
)

_REPLY_LOG_DDL = """
CREATE TABLE reply_log (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    message_id  TEXT NOT NULL,
    conv_id     TEXT NOT NULL,
    conv_name   TEXT,
    in_text     TEXT,
    in_type     INTEGER,
    msg_time    INTEGER,
    scene       TEXT,
    reply_text  TEXT,
    status      TEXT NOT NULL DEFAULT 'pending',
    error       TEXT,
    created_at  REAL,
    replied_at  REAL,
    attempts    INTEGER NOT NULL DEFAULT 0,
    trace_id    TEXT NOT NULL DEFAULT '',
    last_step   TEXT NOT NULL DEFAULT '',
    duration_ms INTEGER,
    dify_turn   TEXT NOT NULL DEFAULT '',
    UNIQUE(conv_id, message_id)
)
"""

_REPLY_LOG_INDEXES = """
CREATE INDEX IF NOT EXISTS idx_reply_status ON reply_log(status);
CREATE INDEX IF NOT EXISTS idx_reply_conv   ON reply_log(conv_id);
"""

REPLY_LOG_SCHEMA = _REPLY_LOG_DDL + ";\n" + _REPLY_LOG_INDEXES

SCHEMA = (
    _REPLY_LOG_DDL.replace("CREATE TABLE reply_log", "CREATE TABLE IF NOT EXISTS reply_log")
    + ";\n"
    + _REPLY_LOG_INDEXES
    + """
CREATE TABLE IF NOT EXISTS manual_commands (
    server          TEXT NOT NULL,
    device_code     TEXT NOT NULL,
    command_id      TEXT NOT NULL,
    lease_token     TEXT NOT NULL,
    status          TEXT NOT NULL DEFAULT 'unknown' CHECK(status IN ('unknown','succeeded','failed')),
    message_id      TEXT NOT NULL DEFAULT '',
    receipt_state   TEXT NOT NULL DEFAULT 'pending' CHECK(receipt_state IN ('pending','acked','rejected')),
    error           TEXT NOT NULL DEFAULT '',
    purpose         TEXT NOT NULL DEFAULT '',
    created_at      REAL NOT NULL,
    updated_at      REAL NOT NULL,
    PRIMARY KEY(server,device_code,command_id,lease_token)
);
CREATE INDEX IF NOT EXISTS idx_manual_receipts ON manual_commands(server,device_code,receipt_state,created_at);
CREATE TABLE IF NOT EXISTS welcome_deliveries (
    conv_id TEXT PRIMARY KEY,
    trigger_id TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('preparing','ready','sending','held','sent','cancelled')),
    reply_text TEXT NOT NULL DEFAULT '',
    parts_json TEXT NOT NULL DEFAULT '[]',
    next_part INTEGER NOT NULL DEFAULT 0,
    consume_trigger INTEGER NOT NULL DEFAULT 1,
    error TEXT NOT NULL DEFAULT '',
    updated_at REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS opening_cards (
    conv_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    version TEXT NOT NULL,
    text_id TEXT NOT NULL,
    trigger_id TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'ready' CHECK(state IN ('ready','sending','sent','unknown','held')),
    attempts INTEGER NOT NULL DEFAULT 0,
    created_at REAL NOT NULL,
    retry_at REAL NOT NULL,
    error TEXT NOT NULL DEFAULT '',
    message_id TEXT NOT NULL DEFAULT '',
    PRIMARY KEY(conv_id,seq,version)
);
CREATE INDEX IF NOT EXISTS idx_opening_cards_ready ON opening_cards(state,retry_at);
CREATE TABLE IF NOT EXISTS reply_recoveries (
    id INTEGER PRIMARY KEY,
    conv_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    operator TEXT NOT NULL,
    reason TEXT NOT NULL,
    previous_status TEXT NOT NULL,
    previous_error TEXT,
    requested_at REAL NOT NULL,
    outcome TEXT NOT NULL DEFAULT 'queued',
    outcome_error TEXT,
    finished_at REAL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_active_reply_recovery
    ON reply_recoveries(conv_id,message_id) WHERE finished_at IS NULL;
CREATE TABLE IF NOT EXISTS contact_baselines (
    account_key TEXT PRIMARY KEY,
    initialized_at REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS observed_contacts (
    account_key TEXT NOT NULL,
    contact_id TEXT NOT NULL,
    first_seen_at REAL NOT NULL,
    welcome_pending INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(account_key,contact_id)
);
"""
)

# Operator controls are a separate ledger. They never rewrite sent/unknown rows.
QUEUE_SCHEMA = """
CREATE TABLE IF NOT EXISTS reply_queue_overrides (
  account_id TEXT NOT NULL, conv_id TEXT NOT NULL, version TEXT NOT NULL,
  paused INTEGER NOT NULL DEFAULT 0, priority INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(account_id,conv_id)
);
CREATE TABLE IF NOT EXISTS reply_queue_controls (
  id TEXT PRIMARY KEY, account_id TEXT NOT NULL, epoch TEXT NOT NULL,
  status TEXT NOT NULL, reason TEXT NOT NULL, created_at REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS reply_queue_activity (
  account_id TEXT NOT NULL, conv_id TEXT NOT NULL, message_id TEXT NOT NULL,
  phase TEXT NOT NULL, PRIMARY KEY(account_id,conv_id)
);
CREATE TABLE IF NOT EXISTS recipient_picker_holds (
  account_id TEXT NOT NULL, conv_id TEXT NOT NULL, search_digest TEXT NOT NULL,
  detected_at REAL NOT NULL, PRIMARY KEY(account_id,conv_id,search_digest)
);
CREATE TABLE IF NOT EXISTS recipient_misroute_holds (
  account_id TEXT NOT NULL, peer_id TEXT NOT NULL, search_digest TEXT NOT NULL,
  detected_at REAL NOT NULL, PRIMARY KEY(account_id,peer_id,search_digest)
);
CREATE TABLE IF NOT EXISTS reply_plans (
  account_id TEXT NOT NULL, conv_id TEXT NOT NULL, message_id TEXT NOT NULL,
  identity TEXT NOT NULL, response_json TEXT NOT NULL, created_at REAL NOT NULL,
  attempted INTEGER NOT NULL DEFAULT 0, retry_at REAL NOT NULL DEFAULT 0,
  PRIMARY KEY(account_id,conv_id,message_id)
);
CREATE TABLE IF NOT EXISTS reply_deliveries (
  account_id TEXT NOT NULL, conv_id TEXT NOT NULL, message_id TEXT NOT NULL,
  identity TEXT NOT NULL, trace_id TEXT NOT NULL, parts_json TEXT NOT NULL,
  receipts_json TEXT NOT NULL DEFAULT '[]', step INTEGER NOT NULL DEFAULT 0,
  started_at REAL NOT NULL DEFAULT 0, retry_at REAL NOT NULL DEFAULT 0,
  retries INTEGER NOT NULL DEFAULT 0, created_at REAL NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY(account_id,conv_id,message_id)
);
CREATE INDEX IF NOT EXISTS active_reply_deliveries ON reply_deliveries(account_id,active,created_at);
CREATE TABLE IF NOT EXISTS opening_reviews (
  control_id TEXT PRIMARY KEY, account_id TEXT NOT NULL, conv_id TEXT NOT NULL,
  message_id TEXT NOT NULL, cutoff REAL NOT NULL, operator TEXT NOT NULL,
  note TEXT NOT NULL, before_json TEXT NOT NULL, created_at REAL NOT NULL
);
"""
_queue_account = ""
_queue_epoch = ""
_QUEUE_UNRESOLVED = """(selected.status='unknown' OR NOT EXISTS (
    SELECT 1 FROM reply_log AS answered WHERE answered.conv_id=selected.conv_id
      AND answered.id>selected.id AND answered.msg_time>=selected.msg_time
      AND answered.status='sent' AND answered.last_step='sent-confirmed'
      AND COALESCE(answered.scene,'') NOT LIKE '开场%'
))"""


def queue_context(account: str, epoch: str) -> None:
    global _queue_account, _queue_epoch
    changed = epoch != _queue_epoch or account != _queue_account
    _queue_account, _queue_epoch = str(account or ""), str(epoch or "")
    if changed and account:
        with _welcome_conn() as con:
            con.execute("DELETE FROM reply_queue_activity WHERE account_id=?", (str(account),))


def _queue_direct(account: str, conv: str) -> bool:
    """单聊会话属于当前账号，且对方不是自己。

    自己给自己的会话（`S:<自己>_<自己>`，文件传输/自己的聊天）在 id 形状上满足
    前缀条件，但服务端 `directRecipientPeer` 明确排除 peer == account：上报后
    整包快照会被判「队列项无效」，一条脏数据就让队列同步一直 409，网页上看不到
    任何待回复，暂停/恢复全部失效。这里与服务端保持同一口径。
    """
    if not account or not conv.startswith("S:"):
        return False
    members = conv[2:]
    prefix, suffix = account + "_", "_" + account
    if members.startswith(prefix):
        peer = members[len(prefix):]
    elif members.endswith(suffix):
        peer = members[: -len(suffix)]
    else:
        return False
    return bool(peer) and peer != account


def _queue_version(row: dict) -> str:
    return hashlib.sha256(json.dumps([row["id"], row["message_id"], row["msg_time"], row["in_text"]],
                                    ensure_ascii=False).encode("utf-8")).hexdigest()[:32]


def _queue_rounds(con, account: str) -> list[dict]:
    rows = con.execute(f"""SELECT selected.* FROM reply_log AS selected
                          WHERE selected.status IN ('pending','failed','held','unknown')
                            AND {_QUEUE_UNRESOLVED} ORDER BY selected.msg_time,selected.id""").fetchall()
    grouped: dict[str, list] = {}
    for row in rows:
        if _queue_direct(account, row["conv_id"]):
            grouped.setdefault(row["conv_id"], []).append(dict(row))
    overrides = {row["conv_id"]: dict(row) for row in con.execute(
        "SELECT * FROM reply_queue_overrides WHERE account_id=?", (account,))}
    activities = {row["conv_id"]: dict(row) for row in con.execute(
        "SELECT * FROM reply_queue_activity WHERE account_id=?", (account,))}
    plans = {(row["conv_id"], row["message_id"]): dict(row) for row in con.execute(
        "SELECT conv_id,message_id,response_json,retry_at FROM reply_plans WHERE account_id=?", (account,))}
    result = []
    for cid, batch in grouped.items():
        sending = [row for row in batch if row["last_step"] == "sending"]
        target = (sending[0] if sending else max(batch, key=lambda row: (
            bool((row["in_text"] or "").strip()), row["msg_time"] or 0, row["id"])))
        version = _queue_version(target)
        override = overrides.get(cid) or {}
        if override.get("version") != version:
            override = {}
        state = target["status"]
        plan = plans.get((cid, target["message_id"])) or {}
        if target["last_step"] == "sending":
            state = "sending"
        elif target["last_step"] == "delivery-waiting":
            state = "paused" if override.get("paused") else "waiting"
        elif state in ("pending", "failed"):
            if target["last_step"] == "recipient-blocked":
                state = "held"
            elif override.get("paused"):
                state = "paused"
            elif activities.get(cid, {}).get("message_id") == target["message_id"]:
                state = activities[cid]["phase"]
            elif float(plan.get("retry_at") or 0) > time.time():
                state = "waiting"
        preview = target["reply_text"] or ""
        if not preview and plan.get("response_json"):
            try:
                preview = str(json.loads(plan["response_json"]).get("reply") or "")
            except (ValueError, TypeError):
                pass
        result.append({**target, "version": version, "state": state,
                       "priority": int(override.get("priority") or 0), "count": len(batch),
                       "batch_end": max(row["id"] for row in batch), "reply_preview": preview,
                       "active_ids": {row["id"] for row in batch},
                       "queued_at": min(int(row["created_at"] or 0) for row in batch)})
    return sorted(result, key=lambda row: (-row["priority"], row["msg_time"] or 0, row["id"]))


def queue_snapshot(account: str, limit: int = 500) -> dict:
    con = _conn()
    try:
        rows = _queue_rounds(con, account)
        items = [{"conv_id": row["conv_id"], "message_id": row["message_id"], "version": row["version"],
                  "nickname": row["conv_name"] or "", "preview": row["in_text"] or "",
                  "queued_at": row["queued_at"], "state": row["state"], "count": row["count"],
                  "error": row["error"] or "", "reply_preview": row["reply_preview"],
                  "priority": row["priority"], "order": index + 1,
                   "can_review_opening": _reviewable_opening(con, row),
                   "can_reconcile_reply": row["state"] in ("held", "unknown")}
                  for index, row in enumerate(rows[:limit])]
        return {"items": items, "total": len(rows),
                "executable": sum(row["state"] in ("pending", "failed", "generating", "sending") for row in rows)}
    finally:
        con.close()


def queue_receipts(account: str, epoch: str) -> list[dict]:
    con = _conn()
    try:
        return [dict(row) for row in con.execute(
            "SELECT id,status,reason FROM reply_queue_controls WHERE account_id=? AND epoch=? ORDER BY created_at DESC LIMIT 100",
            (account, epoch))]
    finally:
        con.close()


def _queue_control_target(con, command, account, epoch):
    if not (command.get("id") and command.get("account_id") == account and command.get("epoch") == epoch
            and _queue_account == account and _queue_epoch == epoch
            and 0 <= time.time() * 1000 - float(command.get("created_at") or 0) < 120_000):
        return None
    return next((row for row in _queue_rounds(con, account)
                 if row["conv_id"] == command.get("conv_id") and row["version"] == command.get("version")), None)


def apply_queue_control(command: dict, account: str, epoch: str, *, reconcile=None) -> dict:
    identifier = str(command.get("id") or "")
    action = command.get("action")
    receipt_query = "SELECT id,status,reason FROM reply_queue_controls WHERE id=?"
    con = _conn()
    try:
        proof = None
        if action == "reconcile_reply" and reconcile is not None:
            prior = con.execute(receipt_query, (identifier,)).fetchone()
            if prior:
                return dict(prior)
            candidate = _queue_control_target(con, command, account, epoch)
            if candidate and not _reply_reconciliation_blocker(con, account, candidate):
                # Read/decrypt outside the write lock; recheck the version before recording the result.
                proof = reconcile(candidate)
        con.execute("BEGIN IMMEDIATE")
        prior = con.execute(receipt_query, (identifier,)).fetchone()
        if prior:
            return dict(prior)
        status, reason = "expired", "账号、运行代次或来信已变化"
        target = _queue_control_target(con, command, account, epoch)
        if target:
            state = target["state"]
            allowed = (_reviewable_opening(con, target) if action == "review_opening" else
                       state == "paused" if action == "resume" else state in ("pending", "failed", "generating", "waiting"))
            if action == "reconcile_reply":
                status, reason = _reply_reconciliation_result(con, account, target, proof)
            elif action not in ("top", "pause", "skip", "resume", "review_opening") or not allowed:
                status, reason = "rejected", "已经发送、被拦截或待核对，操作未执行"
            elif action == "review_opening":
                note = str(command.get("review_note") or "").strip()
                operator = str(command.get("operator_id") or "").strip()
                if command.get("verified_unsent") is not True or not 4 <= len(note) <= 500 or not operator:
                    status, reason = "rejected", "恢复需要未发送声明、核对说明和操作者"
                else:
                    cid, mid = target["conv_id"], target["message_id"]
                    before = [dict(row) for row in con.execute(
                        "SELECT * FROM reply_log WHERE conv_id=? AND status IN ('held','pending','failed') ORDER BY id", (cid,))]
                    cutoff = min(float(row["msg_time"] or 0) for row in before)
                    con.execute("INSERT INTO opening_reviews VALUES (?,?,?,?,?,?,?,?,?)",
                                (identifier, account, cid, mid, cutoff, operator, note,
                                 json.dumps(before, ensure_ascii=False), time.time()))
                    turn = "\n".join(str(row["dify_turn"] or row["in_text"] or "") for row in before)[-2000:]
                    con.execute("UPDATE reply_log SET status='pending',error=NULL,last_step='opening-review-queued',replied_at=NULL,dify_turn=? WHERE id=?",
                                (turn, target["id"]))
                    con.execute("DELETE FROM reply_plans WHERE account_id=? AND conv_id=?", (account, cid))
                    con.execute("DELETE FROM reply_queue_overrides WHERE account_id=? AND conv_id=?", (account, cid))
                    status, reason = "applied", "核对已登记，等待客户端重新检查并处理"
            else:
                cid, version = target["conv_id"], target["version"]
                priority = target["priority"]
                if action == "top":
                    # Repeated clicks cannot push other already-prioritized clients backwards.
                    priority = priority or int(time.time() * 1000)
                if action == "skip":
                    con.execute(f"""UPDATE reply_log AS selected SET status='skipped',last_step='operator-skipped',
                        error='运营本轮不回复' WHERE conv_id=? AND id<=? AND
                        ((status IN ('pending','failed') AND last_step NOT IN ('sending','recipient-blocked'))
                         OR (status='unknown' AND last_step='delivery-waiting'))
                        AND {_QUEUE_UNRESOLVED}""", (cid, target["batch_end"]))
                    con.execute("""UPDATE reply_deliveries AS d SET active=0
                        WHERE account_id=? AND conv_id=? AND active=1 AND started_at=0
                        AND EXISTS (SELECT 1 FROM reply_log l WHERE l.conv_id=d.conv_id
                          AND l.message_id=d.message_id AND l.last_step='operator-skipped')""", (account, cid))
                else:
                    con.execute("""INSERT INTO reply_queue_overrides(account_id,conv_id,version,paused,priority)
                        VALUES (?,?,?,?,?) ON CONFLICT(account_id,conv_id) DO UPDATE SET
                        version=excluded.version,paused=excluded.paused,priority=excluded.priority""",
                        (account, cid, version, int(action == "pause"), priority))
                con.execute("DELETE FROM reply_queue_activity WHERE account_id=? AND conv_id=?", (account, cid))
                status, reason = "applied", "客户端已应用"
        con.execute("INSERT INTO reply_queue_controls VALUES (?,?,?,?,?,?)",
                    (identifier, account, epoch, status, reason, time.time()))
        con.commit()
        return {"id": identifier, "status": status, "reason": reason}
    finally:
        con.close()


def _reply_reconciliation_blocker(con, account, target):
    if target["last_step"] == "partial" or target["status"] == "unknown":
        return "本轮可能已发出部分或全部消息，未重新排队"
    if target["state"] == "sending":
        return "本轮正在发送，未重新排队"
    if target["state"] == "paused" or con.execute(
        "SELECT 1 FROM reply_queue_overrides WHERE account_id=? AND conv_id=? AND paused=1",
        (account, target["conv_id"]),
    ).fetchone():
        return "本轮已暂停，未重新排队"
    # Only this persisted stage is written when no input was dispatched. A generic hold,
    # zero attempts alone, or a matching error message cannot authorize another send.
    if target["status"] != "held" or target["last_step"] != "recipient-blocked":
        return "未能确认本轮在发送前停止，未重新排队"
    if not con.execute(f"""SELECT 1 FROM reply_log AS selected WHERE id=? AND {_CATCHUP_ELIGIBLE}
        AND NOT EXISTS (SELECT 1 FROM reply_deliveries d WHERE d.account_id=?
          AND d.conv_id=selected.conv_id AND d.message_id=selected.message_id)
        AND NOT EXISTS (SELECT 1 FROM opening_cards card WHERE card.conv_id=selected.conv_id
          AND card.trigger_id=selected.message_id)""",
        (target["id"], time.time() - 3600, account, account),
    ).fetchone():
        return "来信已变化、已过恢复时限或有其他发件记录，未重新排队"
    return ""


def _reply_reconciliation_result(con, account, target, proof):
    blocker = _reply_reconciliation_blocker(con, account, target)
    if blocker:
        return "rejected", blocker
    proved, reason = proof or (False, "")
    if not proved:
        return "rejected", reason or "未能确认本轮未发出，未重新排队"
    # Decrypted history proves which incoming message was examined, not which conversation
    # is open after search. Keep the original queue entry untouched until Windows can
    # independently observe the active private-chat ID before dispatch.
    return "rejected", "原私聊记录未见回复；还不能确认企微当前打开的私聊就是原会话，本次未重新排队"


_OPENING_FAILED_HOLD = "开场发送失败，暂停本轮，待人工核对"


def _reviewable_opening(con, row: dict) -> bool:
    """A narrow, reviewed restart of a wholly unsent opening; never an unknown replay."""
    cid = row["conv_id"]
    if (row["state"] != "held" or row["last_step"] != "held"
            # Older opening failure callers omitted scene, defaulting to 知识库.
            # Only this exact opening-only error qualifies; history stays intact.
            or row["scene"] not in ("开场", "知识库") or row["error"] != _OPENING_FAILED_HOLD
            or not str(row["in_text"] or "").strip() or not row["msg_time"]):
        return False
    # Inspect the whole contact, including rows not selected by the visible queue.
    if con.execute("""SELECT 1 FROM reply_log WHERE conv_id=? AND
        (status='unknown' OR last_step IN ('sending','partial') OR
         (scene LIKE '开场%' AND status='sent') OR
         (status IN ('held','failed') AND COALESCE(error,'')<>?)) LIMIT 1""",
                   (cid, _OPENING_FAILED_HOLD)).fetchone():
        return False
    if con.execute("SELECT 1 FROM opening_cards WHERE conv_id=? LIMIT 1", (cid,)).fetchone():
        return False
    if con.execute("SELECT 1 FROM welcome_deliveries WHERE conv_id=? AND state NOT IN ('sent','cancelled')", (cid,)).fetchone():
        return False
    if con.execute("SELECT 1 FROM reply_recoveries WHERE conv_id=? AND finished_at IS NULL", (cid,)).fetchone():
        return False
    latest = con.execute("SELECT message_id FROM reply_log WHERE conv_id=? AND message_id NOT LIKE 'opening:%' ORDER BY msg_time DESC,id DESC LIMIT 1", (cid,)).fetchone()
    return bool(latest and latest["message_id"] == row["message_id"])


def opening_review(account: str, cid: str, mid: str) -> dict | None:
    with _welcome_conn() as con:
        row = con.execute("SELECT * FROM opening_reviews WHERE account_id=? AND conv_id=? AND message_id=? ORDER BY created_at DESC LIMIT 1",
                          (account, cid, str(mid))).fetchone()
        return dict(row) if row else None


def _queue_permitted(con, cid: str, mid: str) -> bool:
    if _queue_epoch and cid.startswith("S:") and not _queue_direct(_queue_account, cid):
        return False
    if not _queue_direct(_queue_account, cid):
        return True
    target = next((row for row in _queue_rounds(con, _queue_account) if row["conv_id"] == cid), None)
    return bool(target and target["message_id"] == str(mid) and target["state"] in ("pending", "failed", "generating"))


def queue_permitted(cid: str, mid: str) -> bool:
    con = _conn()
    try:
        return _queue_permitted(con, cid, mid)
    finally:
        con.close()


def queue_generating(cid: str, mid: str) -> bool:
    con = _conn()
    try:
        con.execute("BEGIN IMMEDIATE")
        if not _queue_permitted(con, cid, mid):
            return False
        con.execute("""INSERT OR REPLACE INTO reply_queue_activity(account_id,conv_id,message_id,phase)
                       VALUES (?,?,?,'generating')""", (_queue_account, cid, str(mid)))
        con.commit()
        return True
    finally:
        con.close()


def queue_claim_flow(cid: str, mid: str) -> bool:
    con = _conn()
    try:
        con.execute("BEGIN IMMEDIATE")
        if not _queue_permitted(con, cid, mid):
            return False
        con.execute("INSERT OR REPLACE INTO reply_queue_activity VALUES (?,?,?,'sending')",
                    (_queue_account, cid, str(mid)))
        con.commit()
        return True
    finally:
        con.close()


def queue_contact_blocked(cid: str) -> bool:
    return queue_contact_state(cid) in ("paused", "held", "unknown", "sending", "waiting")


def queue_contact_state(cid: str) -> str:
    con = _conn()
    try:
        return next((row["state"] for row in _queue_rounds(con, _queue_account) if row["conv_id"] == cid), "")
    finally:
        con.close()


def queue_generated(cid: str) -> None:
    with _welcome_conn() as con:
        con.execute("DELETE FROM reply_queue_activity WHERE account_id=? AND conv_id=?", (_queue_account, cid))


def save_reply_plan(cid: str, mid: str, identity: str, response: dict) -> None:
    if not response.get("ok") or response.get("skip"):
        return
    encoded = json.dumps(response, ensure_ascii=False)
    if len(encoded) > 200_000:
        raise ValueError("待发计划过大，未发送")
    with _welcome_conn() as con:
        con.execute("""INSERT INTO reply_plans(account_id,conv_id,message_id,identity,response_json,created_at)
            VALUES (?,?,?,?,?,?) ON CONFLICT(account_id,conv_id,message_id) DO NOTHING""",
            (_queue_account, cid, str(mid), identity, encoded, time.time()))


def load_reply_plan(cid: str, mid: str, identity: str) -> dict | None:
    con = _conn()
    try:
        row = con.execute("SELECT * FROM reply_plans WHERE account_id=? AND conv_id=? AND message_id=?",
                          (_queue_account, cid, str(mid))).fetchone()
        if row is None:
            return None
        if row["identity"] != identity or time.time() - row["created_at"] > 600:
            raise ValueError("待发计划的配置、来信或有效期已变化，请核对后处理")
        if row["attempted"]:
            raise ValueError("旧待发计划已有发送尝试，请核对实际落点")
        result = json.loads(row["response_json"])
        if not isinstance(result, dict) or not result.get("ok"):
            raise ValueError("待发计划不完整，请核对")
        return result
    finally:
        con.close()


def retry_unsent_plan(cid: str, mid: str) -> None:
    """Called only with positive pre-Enter evidence and zero confirmed parts."""
    with _welcome_conn() as con:
        con.execute("""UPDATE reply_plans SET attempted=0,retry_at=? WHERE account_id=? AND conv_id=? AND message_id=?
                       AND EXISTS (SELECT 1 FROM reply_log WHERE conv_id=? AND message_id=? AND status='failed')""",
                    (time.time() + 30, _queue_account, cid, str(mid), cid, str(mid)))

def stage_reply_delivery(account: str, cid: str, mid: str, identity: str, trace: str,
                         scene: str, parts: list[dict]) -> bool:
    if not _queue_direct(account, cid) or not parts or not identity:
        return False
    with _welcome_conn() as con:
        con.execute("BEGIN IMMEDIATE")
        if not _queue_permitted(con, cid, mid):
            return False
        if not con.execute("""INSERT OR IGNORE INTO reply_deliveries
            (account_id,conv_id,message_id,identity,trace_id,parts_json,created_at)
            VALUES (?,?,?,?,?,?,?)""", (account, cid, str(mid), identity, trace, json.dumps(parts), time.time())).rowcount:
            return False
        con.execute("""UPDATE reply_log SET status='unknown',last_step='delivery-waiting',scene=?,
            reply_text=?,error='等待发送剩余内容' WHERE conv_id=? AND message_id=?""",
            (scene, "\n".join(p["body"] for p in parts if p["kind"] == "text"), cid, str(mid)))
        return True


def active_reply_deliveries(account: str) -> list[dict]:
    with _welcome_conn() as con:
        rows = con.execute("""SELECT d.*,l.msg_time,l.conv_name,l.in_text,l.dify_turn,l.in_type,
                    EXISTS (SELECT 1 FROM reply_recoveries r WHERE r.conv_id=d.conv_id AND r.message_id=d.message_id
                      AND r.finished_at IS NULL AND r.operator='自动补回') AS catchup
            FROM reply_deliveries d JOIN reply_log l USING(conv_id,message_id)
            WHERE d.account_id=? AND d.active=1 AND l.status='unknown'
            ORDER BY d.created_at""", (account,)).fetchall()
    return [{**dict(row), "parts": json.loads(row["parts_json"]), "receipts": json.loads(row["receipts_json"])}
            for row in rows]


def delivery_paused(account: str, cid: str, mid: str) -> bool:
    with _welcome_conn() as con:
        row = con.execute("""SELECT l.*,o.version FROM reply_log l JOIN reply_queue_overrides o ON o.conv_id=l.conv_id
            WHERE o.account_id=? AND l.conv_id=? AND l.message_id=? AND o.paused=1""",
            (account, cid, str(mid))).fetchone()
        return bool(row and row["version"] == _queue_version(row))


def begin_delivery_part(account: str, cid: str, mid: str, step: int, now: float) -> bool:
    with _welcome_conn() as con:
        changed = con.execute("""UPDATE reply_deliveries SET started_at=?
            WHERE account_id=? AND conv_id=? AND message_id=? AND active=1 AND step=?
            AND started_at=0 AND retry_at<=?""", (now, account, cid, str(mid), step, now)).rowcount
        if changed:
            con.execute("""UPDATE reply_log SET last_step='sending',error='等待企微回执',replied_at=?
                WHERE conv_id=? AND message_id=? AND status='unknown'""", (now, cid, str(mid)))
        return bool(changed)


def defer_delivery_part(account: str, cid: str, mid: str, step: int, retry_at: float, reason: str,
                        *, count_failure: bool = True) -> bool:
    with _welcome_conn() as con:
        changed = con.execute("""UPDATE reply_deliveries SET started_at=0,retry_at=?,retries=retries+?
            WHERE account_id=? AND conv_id=? AND message_id=? AND active=1 AND step=? AND started_at>0""",
            (retry_at, int(count_failure), account, cid, str(mid), step)).rowcount
        if changed:
            con.execute("""UPDATE reply_log SET last_step='delivery-waiting',error=?
                WHERE conv_id=? AND message_id=? AND status='unknown'""", (reason, cid, str(mid)))
        return bool(changed)


def confirm_delivery_part(account: str, cid: str, mid: str, step: int, receipt: str) -> bool:
    if not receipt.startswith(cid + ":") or not receipt[len(cid) + 1:].isdigit():
        return False
    with _welcome_conn() as con:
        con.execute("BEGIN IMMEDIATE")
        plan = con.execute("""SELECT parts_json,receipts_json FROM reply_deliveries
            WHERE account_id=? AND conv_id=? AND message_id=? AND active=1 AND step=? AND started_at>0""",
            (account, cid, str(mid), step)).fetchone()
        if not plan:
            return False
        receipts = json.loads(plan["receipts_json"])
        if receipt in receipts:
            return False
        complete = step + 1 == len(json.loads(plan["parts_json"]))
        con.execute("""UPDATE reply_deliveries SET step=step+1,receipts_json=?,started_at=0,
            retry_at=0,retries=0,active=? WHERE account_id=? AND conv_id=? AND message_id=?""",
            (json.dumps([*receipts, receipt]), int(not complete), account, cid, str(mid)))
        con.execute("""UPDATE reply_log SET status=?,last_step=?,error=?,replied_at=?
            WHERE conv_id=? AND message_id=? AND status='unknown'""",
            ("sent" if complete else "unknown", "sent-confirmed" if complete else "delivery-waiting",
             None if complete else "已确认部分内容，等待余下步骤", time.time(), cid, str(mid)))
        return True


def close_reply_delivery(account: str, cid: str, mid: str, reason: str, *, superseded: bool = False) -> None:
    with _welcome_conn() as con:
        changed = con.execute("""UPDATE reply_deliveries SET active=0
            WHERE account_id=? AND conv_id=? AND message_id=? AND active=1""",
            (account, cid, str(mid))).rowcount
        if changed:
            con.execute("""UPDATE reply_log SET status=?,last_step=?,error=?
                WHERE conv_id=? AND message_id=? AND status='unknown'""",
                ("skipped" if superseded else "unknown", "delivery-replaced" if superseded else "partial",
                 reason, cid, str(mid)))


_RECOVERY_TRIGGER = """
CREATE TRIGGER IF NOT EXISTS record_reply_recovery_result
AFTER UPDATE OF status, last_step ON reply_log
WHEN NEW.last_step NOT IN ('recovery-queued','recipient-recovery-queued','name-recovery-queued','title-recovery-queued',
                           'reviewed-title-recovery-queued','opening-review-queued','catchup-queued',
                           'opening-confirmed','reopen-after-opening','catchup-after-opening','delivery-waiting')
BEGIN
    UPDATE reply_recoveries
    SET outcome=CASE WHEN NEW.last_step='recovery-failed' THEN 'failed' ELSE NEW.status END,
        outcome_error=NEW.error,
        finished_at=CASE WHEN NEW.last_step='sending' THEN NULL
                         ELSE MAX(requested_at,(julianday('now')-2440587.5)*86400.0) END
    WHERE conv_id=NEW.conv_id AND message_id=NEW.message_id AND finished_at IS NULL;
END;
"""

_HAS_INBOUND_TEXT = "TRIM(COALESCE({row}.in_text,''),CHAR(9,10,11,12,13,32))<>''"
_CONTACT_ADDED = f"""selected.in_type=1011 AND NOT {_HAS_INBOUND_TEXT.format(row="selected")}
    AND selected.message_id='contact-added:' || selected.conv_id"""
_RECOVERY_HAS_NEWER_MESSAGE = f"""EXISTS (
    SELECT 1 FROM reply_log AS newer
    WHERE newer.conv_id=selected.conv_id AND {_HAS_INBOUND_TEXT.format(row="newer")}
      AND (COALESCE(newer.msg_time,0),newer.id)>(COALESCE(selected.msg_time,0),selected.id)
)"""
_MISSING_NAME_SKIP = """selected.status='skipped' AND selected.last_step='skipped'
        AND selected.error='会话没有可搜索的名字'"""
_CATCHUP_OPERATOR = "自动补回"
_CATCHUP_AUDIT_REASON = "企微原会话最新来信与出站已复核"
LEGACY_SEND_STALLED = "一分钟内多次尝试仍未发出，已标记异常，待人工核对"
_NO_LEGACY_STALL_RECHECK = f"""NOT EXISTS (
    SELECT 1 FROM reply_recoveries recovery
    WHERE recovery.conv_id=selected.conv_id AND recovery.message_id=selected.message_id
      AND recovery.operator='{_CATCHUP_OPERATOR}' AND recovery.reason='{_CATCHUP_AUDIT_REASON}'
      AND recovery.previous_error='{LEGACY_SEND_STALLED}'
)"""
_RECIPIENT_UNSENT = f"""selected.attempts=0 AND (
    ({_HAS_INBOUND_TEXT.format(row="selected")} AND (
        (selected.status IN ('held','failed') AND selected.last_step='recipient-blocked') OR ({_MISSING_NAME_SKIP})
    )) OR (({_CONTACT_ADDED}) AND selected.status='held' AND (
        selected.last_step='recipient-blocked' OR (selected.last_step='held' AND selected.error=
        '发送前无法核对企微当前会话，已保留待回复记录')
    ))
) AND {_NO_LEGACY_STALL_RECHECK}"""
_TITLE_RETRY_OPERATOR = "recipient-title-ocr"
_TITLE_FAILURE = "发送前无法核对企微当前会话，已保留待回复记录"
RECIPIENT_ALIAS_MISSING = "此会话没有可唯一搜索的企微名称，已单独保留待回复记录"
REVIEWED_TITLE_SHAPE_HOLD = "旧回复未确认是单条纯文本，待核对"
_REVIEWED_TITLE_RECOVERY = "reviewed-title-recovery-queued"
_QUEUED_RECOVERY_STEPS = (
    "recovery-queued", "recipient-recovery-queued", "name-recovery-queued", "title-recovery-queued",
    _REVIEWED_TITLE_RECOVERY, "opening-review-queued", "catchup-queued", "catchup-after-opening",
)
_QUEUED_RECOVERY_STEPS_SQL = ",".join(f"'{step}'" for step in _QUEUED_RECOVERY_STEPS)
_UNCERTAIN_SEND = """(attempt.status='unknown' OR attempt.last_step IN ('sending','partial'))
    AND MAX(COALESCE(attempt.replied_at,0),COALESCE(attempt.msg_time,0))>={since}"""
_UNCERTAIN_CONVERSATION_SEND = f"""EXISTS (
    SELECT 1 FROM reply_log AS attempt WHERE attempt.conv_id=selected.conv_id
      AND {_UNCERTAIN_SEND.format(since="selected.msg_time")}
)"""
_UNCONFIRMED_OPENING = """attempt.scene='开场' AND attempt.status='unknown'
    AND NOT EXISTS (
        SELECT 1 FROM opening_cards WHERE conv_id=attempt.conv_id AND trigger_id=attempt.message_id
    )"""
_TITLE_RECIPIENT_UNSENT = f"""selected.status='held' AND selected.last_step='held'
    AND selected.attempts=0 AND {_HAS_INBOUND_TEXT.format(row="selected")}
    AND selected.error='{_TITLE_FAILURE}'
    AND {_NO_LEGACY_STALL_RECHECK}
    AND NOT EXISTS (
        SELECT 1 FROM reply_recoveries recovery
        WHERE recovery.conv_id=selected.conv_id AND recovery.message_id=selected.message_id
          AND (recovery.operator='{_TITLE_RETRY_OPERATOR}' OR recovery.finished_at IS NULL)
    )"""
_SKIP_SUPERSEDED_RECOVERY = f"""UPDATE reply_log AS selected
    SET status='skipped',last_step='skipped',error='恢复排队后收到更新的消息',replied_at=?
    WHERE last_step IN ({_QUEUED_RECOVERY_STEPS_SQL})
    AND {_RECOVERY_HAS_NEWER_MESSAGE}"""
_LEGACY_PARTIAL = re.compile(r"^(?:已确认 [1-9]\d* 段文本，|开场第 \d+ 项未完成，已有 [1-9]\d* 项执行成功：)")


# Older clients left these rows in a generic hold before touching the composer.
# A previously finished hold can be reconsidered once the current native lookup
# yields a unique alias. Ambiguous or started sends are never eligible here.
_LEGACY_SHORT_SEARCH_HOLD = """COALESCE(selected.error, '') IN (
    '搜索词过短（1 个 ASCII 字符），企微搜索会命中多个联系人，改人工处理',
    '搜索词过短（2 个 ASCII 字符），企微搜索会命中多个联系人，改人工处理'
)"""
# The old stall timer could finish an automatic catch-up before it reached
# the composer. Ignore only that transition. A repeat from an already stalled
# row still counts, and the caller must recheck the private chat before send.
_LEGACY_CATCHUP_STALL = f"""selected.error='{LEGACY_SEND_STALLED}'
    AND r.operator='{_CATCHUP_OPERATOR}' AND r.previous_status='held'
    AND r.reason='{_CATCHUP_AUDIT_REASON}'
    AND r.previous_error='{_TITLE_FAILURE}' AND r.finished_at IS NOT NULL
    AND r.outcome='held' AND r.outcome_error='{LEGACY_SEND_STALLED}'"""
_CATCHUP_ELIGIBLE = f"""selected.status='held' AND selected.attempts=0 AND selected.msg_time>=?
    AND selected.last_step IN ('held','recipient-blocked')
    AND (selected.error IN ('消息已超过自动恢复时限，请人工核对','该会话开场结果待人工核对',
                             '{_TITLE_FAILURE}','{LEGACY_SEND_STALLED}','{RECIPIENT_ALIAS_MISSING}')
         OR selected.last_step='recipient-blocked' OR {_LEGACY_SHORT_SEARCH_HOLD})
    AND ({_HAS_INBOUND_TEXT.format(row="selected")} OR selected.in_type=38)
    AND NOT {_RECOVERY_HAS_NEWER_MESSAGE}
    AND NOT {_UNCERTAIN_CONVERSATION_SEND}
    AND NOT EXISTS (SELECT 1 FROM reply_queue_overrides o WHERE o.account_id=? AND o.conv_id=selected.conv_id AND o.paused=1)
    AND NOT EXISTS (SELECT 1 FROM welcome_deliveries w WHERE w.conv_id=selected.conv_id AND w.state NOT IN ('sent','cancelled'))
    AND NOT EXISTS (SELECT 1 FROM reply_recoveries r WHERE r.conv_id=selected.conv_id AND r.message_id=selected.message_id
        AND NOT (({_LEGACY_SHORT_SEARCH_HOLD} AND r.operator<>'{_CATCHUP_OPERATOR}' AND r.finished_at IS NOT NULL
                  AND COALESCE(r.outcome,'')='held' AND COALESCE(r.outcome_error,'')=selected.error)
                 OR COALESCE(({_LEGACY_CATCHUP_STALL}),0)))
    AND NOT EXISTS (SELECT 1 FROM reply_plans p WHERE p.conv_id=selected.conv_id AND p.message_id=selected.message_id
                    AND p.attempted<>0)
"""


def catchup_candidates(account: str, cutoff: float) -> list[dict]:
    with _welcome_conn() as con:
        rows = con.execute(f"""SELECT selected.* FROM reply_log selected WHERE {_CATCHUP_ELIGIBLE}
            ORDER BY selected.msg_time DESC,selected.id DESC LIMIT 150""", (cutoff, account)).fetchall()
    return [dict(row) for row in rows if _queue_direct(account, row["conv_id"])]


def queue_catchup(account: str, cid: str, mid: str, cutoff: float) -> bool:
    if not _queue_direct(account, cid) or account != _queue_account:
        return False
    with _welcome_conn() as con:
        con.execute("BEGIN IMMEDIATE")
        previous = con.execute(f"""SELECT status,error FROM reply_log selected WHERE {_CATCHUP_ELIGIBLE}
            AND conv_id=? AND message_id=?""", (cutoff, account, cid, str(mid))).fetchone()
        if not previous:
            return False
        now = time.time()
        con.execute("""UPDATE reply_log SET status='pending',last_step='catchup-queued',error=NULL
            WHERE conv_id=? AND message_id=?""", (cid, str(mid)))
        con.execute("""INSERT INTO reply_recoveries
            (conv_id,message_id,operator,reason,previous_status,previous_error,requested_at)
                       VALUES (?,?,?,?,?,?,?)""", (cid, str(mid), _CATCHUP_OPERATOR, _CATCHUP_AUDIT_REASON,
                                      previous["status"], previous["error"], now))
        return True



def _conn() -> sqlite3.Connection:
    con = sqlite3.connect(DB_PATH)
    con.row_factory = sqlite3.Row
    return con


_REPLY_MIGRATIONS = {
    "attempts": "INTEGER NOT NULL DEFAULT 0",
    "trace_id": "TEXT NOT NULL DEFAULT ''",
    "last_step": "TEXT NOT NULL DEFAULT ''",
    "duration_ms": "INTEGER",
    "dify_turn": "TEXT NOT NULL DEFAULT ''",
}
@contextmanager
def _welcome_conn():
    con = _conn()
    try:
        with con:
            yield con
    finally:
        con.close()


def stage_opening_card(cid: str, seq: int, version: str, text_id: str, due_at: float, *, trigger_id: str = "") -> None:
    with _welcome_conn() as con:
        con.execute("""INSERT OR IGNORE INTO opening_cards(conv_id,seq,version,text_id,trigger_id,created_at,retry_at)
                       VALUES (?,?,?,?,?,?,?)""", (cid, seq, version, text_id, trigger_id, time.time(), due_at))


OPENING_MULTIPLE_OUTBOUND = "同一发送时段有多条新增出站，需核对实际落点"


def unconfirmed_opening_attempts(ambiguous_since: float | None = None) -> list[dict]:
    with _welcome_conn() as con:
        return [dict(row) for row in con.execute(
            """SELECT * FROM reply_log WHERE scene='开场' AND status='unknown'
               AND last_step='unknown' AND COALESCE(reply_text,'')<>''
               AND (error LIKE '%已执行发送，企微库未确认目标会话%'
                    OR error LIKE '%未回读到目标会话中唯一的新消息%'
                    OR (replied_at>=? AND (error=? OR error LIKE ?)))
               ORDER BY replied_at DESC""", (ambiguous_since, OPENING_MULTIPLE_OUTBOUND, "%：" + OPENING_MULTIPLE_OUTBOUND))]


_CONFIRMED_OPENING_WITHOUT_CARDS = """FROM reply_log r
    WHERE r.status='sent' AND r.last_step='sent-confirmed' AND r.scene='开场'
      AND r.replied_at>=:since
      AND (substr(r.conv_id,1,length(:prefix))=:prefix OR
           (substr(r.conv_id,1,2)='S:' AND substr(r.conv_id,-length(:suffix))=:suffix))
      AND NOT EXISTS (SELECT 1 FROM opening_cards c WHERE c.conv_id=r.conv_id)"""


def has_recent_confirmed_opening_without_cards(account: str, since: float) -> bool:
    with _welcome_conn() as con:
        return con.execute(f"""SELECT 1 {_CONFIRMED_OPENING_WITHOUT_CARDS}
            AND r.message_id GLOB 'opening:[0-9]*' AND r.reply_text<>'' LIMIT 1""",
            {"since": since, "prefix": f"S:{account}_", "suffix": f"_{account}"}).fetchone() is not None


def confirmed_opening_without_cards(account: str, seq: int, body: str, since: float) -> list[dict]:
    with _welcome_conn() as con:
        return [dict(row) for row in con.execute(
            f"""SELECT r.conv_id,r.message_id {_CONFIRMED_OPENING_WITHOUT_CARDS}
                 AND r.reply_text=:body
                 AND substr(r.message_id,1,length(:opening || r.conv_id || ':'))=(:opening || r.conv_id || ':')
               ORDER BY r.replied_at DESC LIMIT 25""",
            {"since": since, "prefix": f"S:{account}_", "suffix": f"_{account}",
             "body": body, "opening": f"opening:{seq}:"})]


def register_missing_opening_card(cid: str, text_id: str, card: tuple,
                                  text_sent_at: float, trigger_id: str = "", detail: str = "") -> bool:
    seq, version, due, state, card_id = card
    if not (state == "held" and not card_id
            or state == "sent" and card_id.startswith(cid + ":") and card_id[len(cid) + 1:].isdigit()):
        return False
    with _welcome_conn() as con:
        # Any existing lifecycle (including another version's hold) takes
        # precedence over a historical repair. Never reopen or replace it.
        return con.execute(
            """INSERT OR IGNORE INTO opening_cards
               (conv_id,seq,version,text_id,trigger_id,created_at,retry_at,state,message_id,error)
               SELECT ?,?,?,?,?,?,?,?,?,? WHERE NOT EXISTS (
                   SELECT 1 FROM opening_cards WHERE conv_id=?)""",
            (cid, seq, version, text_id, trigger_id, text_sent_at, due, state, card_id, detail, cid)).rowcount == 1


def record_opening_evidence(cid: str, text_id: str, trigger_id: str, seq: int, body: str,
                            cards: list[tuple], *, resolve_attempt: bool = False,
                            reply_id: str = "") -> bool:
    """Commit the text receipt and its dependent cards before routing another reply."""
    with _welcome_conn() as con:
        con.execute("BEGIN IMMEDIATE")
        if resolve_attempt:
            change = con.execute(
                """UPDATE reply_log SET status='sent',last_step='sent-confirmed',error=NULL
                   WHERE conv_id=? AND message_id=? AND scene='开场'
                     AND status='unknown' AND last_step='unknown'""", (cid, trigger_id))
            if not change.rowcount:
                return False
        con.execute(
            """INSERT OR IGNORE INTO reply_log
               (message_id,conv_id,msg_time,scene,reply_text,status,last_step,created_at,replied_at)
               VALUES (?,?,0,'开场',?,'sent','sent-confirmed',?,?)""",
            (f"opening:{seq}:{text_id}", cid, body, time.time(), time.time()))
        for card_seq, version, due, state, card_id in cards:
            con.execute(
                """INSERT INTO opening_cards
                   (conv_id,seq,version,text_id,trigger_id,created_at,retry_at,state,message_id)
                   VALUES (?,?,?,?,?,?,?,?,?)
                   ON CONFLICT(conv_id,seq,version) DO UPDATE SET
                     state='sent',message_id=excluded.message_id,error=''
                   WHERE excluded.state='sent' AND opening_cards.state IN ('ready','unknown','held')""",
                (cid, card_seq, version, text_id, trigger_id, time.time(), due, state, card_id))
        if reply_id:
            con.execute(
                """UPDATE reply_log SET status='pending',last_step='opening-confirmed',error=NULL,replied_at=NULL
                   WHERE conv_id=? AND message_id=? AND status='held' AND last_step='held'
                     AND error='该会话开场结果待人工核对'""", (cid, reply_id))
        return True


def opening_texts(cid: str) -> list[str]:
    with _welcome_conn() as con:
        return [row[0] for row in con.execute(
            """SELECT reply_text FROM reply_log
               WHERE conv_id=? AND status='sent' AND scene='开场'
                 AND message_id LIKE 'opening:%' AND COALESCE(reply_text,'')<>''
               GROUP BY reply_text ORDER BY min(id) LIMIT 20""", (cid,))]


def opening_held_question(cid: str) -> dict | None:
    with _welcome_conn() as con:
        row = con.execute(
            f"""SELECT * FROM reply_log AS selected WHERE conv_id=? AND
                {_HAS_INBOUND_TEXT.format(row="selected")} ORDER BY msg_time DESC,id DESC LIMIT 1""",
            (cid,)).fetchone()
        if row and row["status"] == "held" and row["error"] == "该会话开场结果待人工核对":
            return dict(row)
        return None


def pending_opening_cards(now: float) -> list[dict]:
    with _welcome_conn() as con:
        return [dict(row) for row in con.execute(
            """SELECT task.* FROM opening_cards task
               WHERE task.state IN ('ready','unknown') AND task.retry_at<=?
                 AND NOT EXISTS (
                   SELECT 1 FROM opening_cards prior
                   WHERE prior.conv_id=task.conv_id AND prior.version=task.version AND prior.seq<task.seq
                     AND prior.state IN ('ready','sending','unknown')
                 )
               ORDER BY task.retry_at,task.seq LIMIT 10""", (now,))]


def begin_opening_card(cid: str, seq: int, version: str) -> bool:
    with _welcome_conn() as con:
        return con.execute("UPDATE opening_cards SET state='sending',attempts=attempts+1 WHERE conv_id=? AND seq=? AND version=? AND state='ready'",
                           (cid, seq, version)).rowcount == 1


def opening_card_evidence(cid: str) -> set[str]:
    with _welcome_conn() as con:
        return {row[0] for row in con.execute(
            "SELECT message_id FROM opening_cards WHERE conv_id=? AND state='sent'", (cid,))}


def confirmed_opening_outbounds(cid: str) -> set[str]:
    with _welcome_conn() as con:
        texts = {receipt for row in con.execute(
            """SELECT message_id FROM reply_log WHERE conv_id=? AND scene='开场'
               AND status='sent' AND last_step='sent-confirmed' AND message_id LIKE 'opening:%'""",
            (cid,)) if (receipt := row[0].split(":", 2)[-1]).startswith(cid + ":")
            and receipt[len(cid) + 1:].isdigit()}
        cards = {row[0] for row in con.execute(
            "SELECT message_id FROM opening_cards WHERE conv_id=? AND state='sent'", (cid,))}
        return texts | cards


def reconcile_opening_card(cid: str, seq: int, version: str, state: str, detail: str, message_id: str = "") -> None:
    with _welcome_conn() as con:
        con.execute("""UPDATE opening_cards SET state=?,retry_at=?,error=?,message_id=?
                       WHERE conv_id=? AND seq=? AND version=? AND state='unknown'""",
                    (state, time.time()+60, detail[:500], message_id, cid, seq, version))


def confirm_ready_opening_card(cid: str, seq: int, version: str, text_id: str,
                               message_id: str, detail: str) -> bool:
    """Record anchored evidence without reserving or counting a desktop attempt."""
    with _welcome_conn() as con:
        return con.execute("""UPDATE opening_cards SET state='sent',error=?,message_id=?
            WHERE conv_id=? AND seq=? AND version=? AND state='ready' AND text_id=?
              AND NOT EXISTS (SELECT 1 FROM opening_cards AS confirmed
                              WHERE confirmed.conv_id=? AND confirmed.state='sent' AND confirmed.message_id=?)""",
                           (detail[:500], message_id, cid, seq, version, text_id, cid, message_id)).rowcount == 1


def opening_card_pending_count() -> int:
    with _welcome_conn() as con:
        return con.execute("SELECT count(*) FROM opening_cards WHERE state='ready'").fetchone()[0]


def finish_opening_card(cid: str, seq: int, version: str, state: str, detail: str, message_id: str = "") -> None:
    with _welcome_conn() as con:
        con.execute("""UPDATE opening_cards SET
                    state=CASE WHEN ?='deferred' THEN 'ready'
                               WHEN ?='ready' AND attempts>=3 THEN 'held' ELSE ? END,
                    attempts=attempts-CASE WHEN ?='deferred' THEN 1 ELSE 0 END,
                    retry_at=?,error=?,message_id=? WHERE conv_id=? AND seq=? AND version=? AND state='sending'""",
                    (state, state, state, state, time.time()+60, detail[:500], message_id, cid, seq, version))


def defer_opening_card(cid: str, seq: int, version: str, *, hold: bool, detail: str) -> None:
    with _welcome_conn() as con:
        con.execute("UPDATE opening_cards SET state=?,retry_at=?,error=? WHERE conv_id=? AND seq=? AND version=? AND state='ready'",
                    ('held' if hold else 'ready', time.time()+60, detail[:500], cid, seq, version))


def _legacy_unique_on_message_id(con: sqlite3.Connection) -> bool:
    """旧库把 message_id 设成全局 UNIQUE，需要重建表才能去掉。

    只看 message_id 单列的唯一索引：如果索引列正好是 ['message_id']，
    说明还是旧结构；(conv_id, message_id) 两列索引不算。
    """
    try:
        indexes = con.execute("PRAGMA index_list(reply_log)").fetchall()
    except sqlite3.DatabaseError:
        return False
    for row in indexes:
        if not row["unique"]:
            continue
        columns = [r["name"] for r in con.execute(f"PRAGMA index_info({row['name']!r})")]
        if columns == ["message_id"]:
            return True
    return False


def _migrate_reply_log_key(con: sqlite3.Connection) -> None:
    """把 message_id 全局唯一改成 (conv_id, message_id) 复合唯一。

    SQLite 改不了索引约束，只能重建表。旧行原样搬过来；万一旧库里已经有
    (conv_id, message_id) 重复的历史脏数据，INSERT OR IGNORE 保留 id 最小的
    那条，避免迁移因约束冲突整体失败。
    """
    if not _legacy_unique_on_message_id(con):
        return
    columns = ", ".join(_REPLY_LOG_COLUMNS)
    con.execute("ALTER TABLE reply_log RENAME TO reply_log_legacy")
    con.execute(_REPLY_LOG_DDL)
    con.execute(
        f"INSERT OR IGNORE INTO reply_log ({columns}) "
        f"SELECT {columns} FROM reply_log_legacy ORDER BY id"
    )
    con.execute("DROP TABLE reply_log_legacy")
    con.executescript(_REPLY_LOG_INDEXES)


def init() -> None:
    con = _conn()
    try:
        con.executescript(SCHEMA)
        con.executescript(QUEUE_SCHEMA)
        manual_columns = {row["name"] for row in con.execute("PRAGMA table_info(manual_commands)")}
        if "purpose" not in manual_columns:
            con.execute("ALTER TABLE manual_commands ADD COLUMN purpose TEXT NOT NULL DEFAULT ''")
        # 老库平滑升级：SQLite 没有 ADD COLUMN IF NOT EXISTS，先看表结构。
        columns = {row["name"] for row in con.execute("PRAGMA table_info(reply_log)")}
        for name, ddl in _REPLY_MIGRATIONS.items():
            if name not in columns:
                con.execute(f"ALTER TABLE reply_log ADD COLUMN {name} {ddl}")
        con.commit()
        _migrate_reply_log_key(con)
        con.execute("DROP TRIGGER IF EXISTS record_reply_recovery_result")
        con.execute(_RECOVERY_TRIGGER)
        con.commit()
    finally:
        con.close()


def _record_incoming(con: sqlite3.Connection, m: dict) -> bool:
    cur = con.execute(
        """INSERT OR IGNORE INTO reply_log
           (message_id, conv_id, conv_name, in_text, in_type, msg_time, status,
            created_at, attempts, trace_id, last_step)
           VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, 0, ?, 'created')""",
        (str(m.get("id")), m.get("conv_id") or "", m.get("conv_name") or "",
         (m.get("text") or "")[:500], int(m.get("type") or 0), int(m.get("time") or 0),
         time.time(), f"tr_{uuid.uuid4().hex[:12]}"),
    )
    return cur.rowcount > 0


def observe_contacts(account_key: str, contact_ids: list[str]) -> tuple[bool, dict[str, float]]:
    """Persist an account's first snapshot without welcoming historical contacts.

    Keep removed contacts and not-yet-named additions across restarts. A partial
    snapshot must never reset the baseline or turn returning old contacts new.
    """
    now = time.time()
    with _welcome_conn() as con:
        con.execute("BEGIN IMMEDIATE")
        initialized = con.execute(
            "SELECT 1 FROM contact_baselines WHERE account_key=?", (account_key,),
        ).fetchone() is not None
        con.executemany(
            "INSERT OR IGNORE INTO observed_contacts VALUES (?,?,?,?)",
            [(account_key, contact_id, now, int(initialized)) for contact_id in contact_ids],
        )
        con.execute("INSERT OR IGNORE INTO contact_baselines VALUES (?,?)", (account_key, now))
        pending = {row["contact_id"]: float(row["first_seen_at"]) for row in con.execute(
            "SELECT contact_id,first_seen_at FROM observed_contacts WHERE account_key=? AND welcome_pending=1",
            (account_key,),
        )}
    return not initialized, pending


def resolve_contact_welcome(account_key: str, contact_id: str, trigger: dict | None = None) -> bool:
    """Consume a new-contact observation and enqueue its trigger atomically."""
    with _welcome_conn() as con:
        con.execute("BEGIN IMMEDIATE")
        changed = con.execute(
            "UPDATE observed_contacts SET welcome_pending=0 "
            "WHERE account_key=? AND contact_id=? AND welcome_pending=1", (account_key, contact_id),
        ).rowcount
        return bool(changed and trigger is not None and _record_incoming(con, trigger))


def record_incoming(m: dict) -> bool:
    """登记一条对方发来的消息。已存在则返回 False（幂等）。"""
    con = _conn()
    try:
        added = _record_incoming(con, m)
        con.commit()
        return added
    finally:
        con.close()


def record_unread(m: dict, *, allow_requeue: bool = True) -> bool:
    """Enqueue a current unread message, or requeue a known unsent skip.

    Sent and unknown outcomes are deliberately left alone: a UI unread badge
    does not prove that the sender did not already deliver a reply.
    """
    if record_incoming(m):
        return True
    if not allow_requeue:
        return False

    message_id = str(m.get("id"))
    conv_id = str(m.get("conv_id") or "")
    con = _conn()
    try:
        row = con.execute(
            "SELECT id,status,error,last_step FROM reply_log WHERE conv_id=? AND message_id=?",
            (conv_id, message_id),
        ).fetchone()
        if row is None:
            return False

        error = str(row["error"] or "")
        requeue = (
            row["status"] == "skipped"
            and (error.startswith("历史消息") or error.startswith("同会话合并到最新一条"))
        ) or (
            row["status"] == "void"
            and row["last_step"] == "failed"
            and ("焦点未落在输入框" in error or "抢不到前台" in error)
        )
        if not requeue:
            return False
        active_welcome = con.execute(
            "SELECT 1 FROM welcome_deliveries WHERE conv_id=? "
            "AND state NOT IN ('sent','cancelled') LIMIT 1",
            (conv_id,),
        ).fetchone()
        if active_welcome:
            return False

        cur = con.execute(
            "UPDATE reply_log SET status='pending',error=NULL,scene=NULL,reply_text=NULL,"
            "replied_at=NULL,last_step='unread-requeued' WHERE id=? AND status=?",
            (row["id"], row["status"]),
        )
        con.commit()
        return cur.rowcount == 1
    finally:
        con.close()


def hold_picker_search(account: str, conv_id: str, search_digest: str) -> None:
    with _welcome_conn() as con:
        con.execute("INSERT OR IGNORE INTO recipient_picker_holds VALUES (?,?,?,?)",
                    (account, conv_id, search_digest, time.time()))


def picker_search_held(account: str, conv_id: str, search_digest: str) -> bool:
    with _welcome_conn() as con:
        return con.execute("SELECT 1 FROM recipient_picker_holds WHERE account_id=? AND conv_id=? AND search_digest=?",
                           (account, conv_id, search_digest)).fetchone() is not None


def hold_misrouted_search(account: str, peer: str, search_digest: str) -> None:
    with _welcome_conn() as con:
        con.execute("INSERT OR IGNORE INTO recipient_misroute_holds VALUES (?,?,?,?)",
                    (account, peer, search_digest, time.time()))


def misrouted_search_held(account: str, peer: str, search_digest: str) -> bool:
    with _welcome_conn() as con:
        return con.execute("SELECT 1 FROM recipient_misroute_holds WHERE account_id=? AND peer_id=? AND search_digest=?",
                           (account, peer, search_digest)).fetchone() is not None


def mark_recipient_blocked(message_id: str, conv_id: str, reason: str, *, reserved_unsent: bool = False) -> bool:
    """Hold a message or a synthetic new-contact trigger before any send attempt."""
    reason = reason.strip()
    if not reason:
        raise ValueError("Recipient hold requires a reason")
    with _welcome_conn() as con:
        state = "status='unknown' AND last_step='sending'" if reserved_unsent else "status='pending'"
        changed = con.execute(
            f"""UPDATE reply_log AS selected SET status='held',last_step='recipient-blocked',
                       error=?,reply_text='',replied_at=?
                WHERE conv_id=? AND message_id=? AND {state} AND attempts=0
                  AND ({_HAS_INBOUND_TEXT.format(row="selected")} OR ({_CONTACT_ADDED}))""",
            (reason[:500], time.time(), str(conv_id), str(message_id)),
        ).rowcount
        if changed and reserved_unsent:
            con.execute("UPDATE reply_plans SET attempted=0 WHERE account_id=? AND conv_id=? AND message_id=?",
                        (_queue_account, str(conv_id), str(message_id)))
    return changed == 1


def recipient_blocked(conv_id: str, *, title_retry: bool = False) -> dict | None:
    """Latest actionable event awaiting recipient confirmation, including legacy skips."""
    eligible = f"({_RECIPIENT_UNSENT} OR {_TITLE_RECIPIENT_UNSENT})" if title_retry else _RECIPIENT_UNSENT
    with _welcome_conn() as con:
        row = con.execute(
            f"""SELECT selected.* FROM reply_log AS selected
                WHERE conv_id=? AND {eligible} AND NOT {_RECOVERY_HAS_NEWER_MESSAGE}""",
            (str(conv_id),),
        ).fetchone()
    return dict(row) if row else None


def recipient_blocked_conversations(since: float, *, title_retry: bool = False) -> list[str]:
    """Find recent recipient holds that remain the latest text in their conversation."""
    eligible = f"({_RECIPIENT_UNSENT} OR {_TITLE_RECIPIENT_UNSENT})" if title_retry else _RECIPIENT_UNSENT
    with _welcome_conn() as con:
        rows = con.execute(
            f"""SELECT selected.conv_id FROM reply_log AS selected
                WHERE msg_time>=? AND {eligible} AND NOT {_RECOVERY_HAS_NEWER_MESSAGE}
                ORDER BY selected.msg_time DESC, selected.id DESC""",
            (since,),
        ).fetchall()
    return [row["conv_id"] for row in rows]


def restore_recipient_blocked(conv_id: str, message_id: str, *, conv_name: str,
                              cutoff: float, outbound_at: float | None, missing_name: bool = False,
                              title_retry: bool = False, reply_only: bool = False,
                              first_contact: bool = False) -> bool:
    """Enqueue the latest eligible text once, after independently reading outbound history."""
    name = conv_name.strip()
    if not name or outbound_at is None or outbound_at < 0 or not isfinite(outbound_at) or not isfinite(cutoff):
        return False
    step = "recipient-recovery-queued"
    if not reply_only:
        if title_retry:
            step = "title-recovery-queued"
        elif missing_name or first_contact:
            step = "name-recovery-queued"
    eligible = _RECIPIENT_UNSENT
    if title_retry:
        eligible = _TITLE_RECIPIENT_UNSENT
    elif missing_name:
        eligible = f"{_RECIPIENT_UNSENT} AND ({_MISSING_NAME_SKIP})"
    with _welcome_conn() as con:
        changed = con.execute(
            f"""UPDATE reply_log AS selected SET conv_name=?,status='pending',
                       last_step=?,error=NULL,replied_at=NULL
                WHERE conv_id=? AND message_id=? AND msg_time>=? AND msg_time>?
                  AND {eligible} AND NOT {_RECOVERY_HAS_NEWER_MESSAGE}
                  AND NOT EXISTS (
                      SELECT 1 FROM welcome_deliveries w WHERE w.conv_id=selected.conv_id
                        AND w.state NOT IN ('sent','cancelled')
                  )
                  AND NOT {_UNCERTAIN_CONVERSATION_SEND}""",
            (name, step, str(conv_id), str(message_id), cutoff, outbound_at),
        ).rowcount
        if changed and title_retry:
            now = time.time()
            con.execute(
                """INSERT INTO reply_recoveries(conv_id,message_id,operator,reason,previous_status,
                       requested_at) VALUES (?,?,?,?,'held',?)""",
                (str(conv_id), str(message_id), _TITLE_RETRY_OPERATOR,
                 "本机收件人复核", now),
            )
    return changed == 1


def pending(include_failed: bool = True, limit: int = 200) -> list[dict]:
    """待发送的条目，按消息时间正序（失败的可一起补发）。"""
    statuses = ("pending", "failed") if include_failed else ("pending",)
    marks = ",".join("?" * len(statuses))
    con = _conn()
    try:
        rows = con.execute(
            f"""SELECT selected.*,
                CASE WHEN selected.last_step='{_REVIEWED_TITLE_RECOVERY}' THEN (
                    SELECT recovery.requested_at FROM reply_recoveries AS recovery
                    WHERE recovery.conv_id=selected.conv_id AND recovery.message_id=selected.message_id
                      AND recovery.finished_at IS NULL
                ) END AS reviewed_title_requested_at
                FROM reply_log AS selected WHERE status IN ({marks})
                AND last_step<>'recipient-blocked' ORDER BY msg_time ASC, id ASC""",
            statuses,
        ).fetchall()
        result = [dict(r) for r in rows]
        if _queue_epoch:
            result = [row for row in result if not row["conv_id"].startswith("S:")
                      or _queue_direct(_queue_account, row["conv_id"])]
        if _queue_account:
            rounds = {row["conv_id"]: row for row in _queue_rounds(con, _queue_account)}
            result = [row for row in result if not _queue_direct(_queue_account, row["conv_id"]) or (
                row["id"] in rounds.get(row["conv_id"], {}).get("active_ids", set())
                and rounds[row["conv_id"]]["state"] in ("pending", "failed", "generating"))]
            result.sort(key=lambda row: (-rounds.get(row["conv_id"], {}).get("priority", 0), row["msg_time"] or 0, row["id"]))
        return result[:limit]
    finally:
        con.close()


def newer_pending(conv_id: str, message_id: str, msg_time: float) -> dict | None:
    """同会话里比这条更新的待回复消息；没有返回 None。

    发送前复核用（2026-11-29）。drain 只在「取快照那一刻」合并同会话的多条
    pending，客户连发的两句话隔着 20 秒扫描节拍会各占一轮：先回旧的那条，
    新消息只能排下一轮，于是出现「客户已经发了姓名电话，AI 还在追问上一句」。
    这里按 (msg_time, id) 严格取更新的一条，让调用方放弃过期的那条。
    """
    con = _conn()
    try:
        row = con.execute(
            """SELECT message_id,msg_time,substr(in_text,1,60) AS in_text FROM reply_log
               WHERE conv_id=? AND status IN ('pending','failed')
                 AND last_step<>'recipient-blocked'
                 AND (msg_time>? OR (msg_time=? AND id>(
                       SELECT id FROM reply_log WHERE conv_id=? AND message_id=?)))
               ORDER BY msg_time DESC,id DESC LIMIT 1""",
            (str(conv_id), float(msg_time or 0), float(msg_time or 0),
             str(conv_id), str(message_id)),
        ).fetchone()
        return dict(row) if row else None
    finally:
        con.close()


def pick_newer_inbound(messages, before_ts: float, self_id: str, before_id: str = "") -> dict | None:
    """从企微最近消息里挑出「比这条更新、还没入队」的客户文本消息。

    2026-11-29：队列只能看到扫描那一刻的快照。客户在 20 秒扫描间隔里又发
    一句时，旧的那条已经在队列里、也已经开始生成回复，于是出现「客户发了
    姓名电话，AI 还在追问上一句」。发送前用这个函数复核企微库：
    有更新的客户文本，就放弃本条，下一轮用最新一条回。

    只认客户发的**带正文**消息：自己的发送记录、加好友系统消息（无正文）、
    图片/表情都没有文本，不参与判断。放这里而不是 autopilot，是为了能在
    不装 pywin32 的机器上直接单测。
    """
    for m in reversed(list(messages or [])):
        stamp = float(m.get("time") or 0)
        same_second_newer = (stamp == before_ts and str(before_id).isdigit()
                             and str(m.get("id") or "").isdigit() and int(m["id"]) > int(before_id))
        if not stamp or (stamp <= before_ts and not same_second_newer):
            continue
        if self_id and str(m.get("sender_id") or "") == str(self_id):
            continue
        text = str(m.get("text") or "").strip()
        if not text:
            # type=0 是新版企微文本格式，store 只解 2/573，正文为空但确实是
            # 客户发的话；不认它就会漏掉「客户刚补了一句」的复核。
            if int(m.get("type") or 0) not in (0, 2, 573):
                continue
            text = "[文本]"
        return {"message_id": str(m.get("id") or ""), "msg_time": stamp, "in_text": text}
    return None


def has_history(conv_id: str, exclude_message_id: str = "") -> bool:
    """该会话除本条之外是否已有真实处理过的记录 —— 用来识别「补发开场」。

    开场只该发一次。真正首次接触「播完就停」没问题（2026-11-25 确认）；
    但如果是给老会话补发（人工此前聊过、或开场一直失败到今天才成功），
    客户这句正在等回答，必须继续走 Agent，不能当成首次接触吞掉。

    「同会话合并到最新一条」的 skipped 记录不算历史：那是本轮扫描刚合并
    掉的同批消息，拿它判断会把首次接触误判成补发。
    """
    con = _conn()
    try:
        return con.execute(
            "SELECT 1 FROM reply_log WHERE conv_id=? AND message_id<>? AND message_id NOT LIKE 'opening:%'"
            " AND NOT (status='skipped' AND COALESCE(error,'') LIKE '同会话合并%')"
            " LIMIT 1",
            (str(conv_id), str(exclude_message_id)),
        ).fetchone() is not None
    finally:
        con.close()


def begin_reply_attempt(message_id: str, conv_id: str, scene: str, reply_text: str = "") -> bool:
    """Commit an uncertain outcome before desktop input so a restart cannot replay it."""
    con = _conn()
    try:
        con.execute("BEGIN IMMEDIATE")
        if not _queue_permitted(con, conv_id, message_id):
            return False
        result = con.execute(
            f"""UPDATE reply_log AS selected SET status='unknown', error=?, scene=?, reply_text=?,
                last_step='sending', replied_at=? WHERE conv_id=? AND message_id=?
                AND status IN ('pending','failed') AND last_step<>'recipient-blocked'
                AND (last_step NOT IN ({_QUEUED_RECOVERY_STEPS_SQL})
                     OR NOT {_RECOVERY_HAS_NEWER_MESSAGE})""",
            ("发送被中断时请核对企微实际落点", scene, reply_text, time.time(), str(conv_id), str(message_id)),
        )
        if result.rowcount == 0:
            con.execute(_SKIP_SUPERSEDED_RECOVERY + " AND selected.conv_id=? AND selected.message_id=?",
                        (time.time(), str(conv_id), str(message_id)))
        else:
            con.execute("UPDATE reply_plans SET attempted=1 WHERE account_id=? AND conv_id=? AND message_id=?",
                        (_queue_account, conv_id, str(message_id)))
        con.commit()
        return result.rowcount == 1
    finally:
        con.close()


def defer_reply_attempt(message_id: str, conv_id: str, previous_step: str | None) -> None:
    """Release a journal reservation after a definitive pre-send veto."""
    with _welcome_conn() as con:
        con.execute("BEGIN IMMEDIATE")
        changed = con.execute("""UPDATE reply_log SET status='pending',last_step=?,error=NULL,replied_at=NULL
            WHERE conv_id=? AND message_id=? AND status='unknown' AND last_step='sending'""",
            (previous_step or "created", conv_id, str(message_id))).rowcount
        if changed:
            con.execute("""UPDATE reply_plans SET attempted=0,retry_at=? WHERE account_id=? AND conv_id=? AND message_id=?""",
                        (time.time() + 20, _queue_account, conv_id, str(message_id)))


def reopen_for_reply(message_id: str, conv_id: str, *, catchup: bool = False) -> bool:
    """把被开场「占位」的记录复位成 pending，让同一条消息能继续走正常回复。

    开场发送前会调 begin_reply_attempt(mid, ...)，把这条记录先置成
    status='unknown'（防止崩溃后重放）。开场文本确认成功后要接着回复客户这句
    话，但 begin_reply_attempt 只接受 pending/failed，于是发送被静默跳过
    （2026-11-25 实测：日志有 [Agent] 生成内容，却没有任何 wecom_send）。
    只在「开场文本已确认」后调用，避免掩盖真正的 unknown。
    """
    con = _conn()
    try:
        cur = con.execute(
            "UPDATE reply_log SET status='pending', error=NULL, last_step=?"
            " WHERE conv_id=? AND message_id=? AND status IN ('unknown','skipped')",
            ("catchup-after-opening" if catchup else "reopen-after-opening", str(conv_id), str(message_id)),
        )
        con.commit()
        return cur.rowcount == 1
    finally:
        con.close()


def has_unconfirmed_opening(conv_id: str) -> bool:
    con = _conn()
    try:
        return con.execute(
            f"SELECT 1 FROM reply_log AS attempt WHERE attempt.conv_id=? AND {_UNCONFIRMED_OPENING} LIMIT 1",
            (str(conv_id),),
        ).fetchone() is not None
    finally:
        con.close()


def recipient_recovery_other_order_uncertain(conv_id: str, since: float) -> bool:
    """Check the exact alternate ID for unresolved sends or welcome delivery."""
    with _welcome_conn() as con:
        return con.execute(
            f"""SELECT 1 WHERE EXISTS (
                SELECT 1 FROM reply_log AS attempt WHERE attempt.conv_id=?
                  AND (({_UNCERTAIN_SEND.format(since="?")}) OR ({_UNCONFIRMED_OPENING}))
            ) OR EXISTS (
                SELECT 1 FROM welcome_deliveries WHERE conv_id=? AND state NOT IN ('sent','cancelled')
            )""",
            (str(conv_id), since, str(conv_id)),
        ).fetchone() is not None


def mark_sent(message_id: str, conv_id: str, scene: str, reply_text: str,
              duration_ms: int = 0, *, verified: bool = False) -> None:
    con = _conn()
    try:
        con.execute(
            "UPDATE reply_log SET status='sent', scene=?, reply_text=?, error=NULL, "
            "last_step=?, attempts=COALESCE(attempts,0)+1, duration_ms=?, "
            "replied_at=? WHERE conv_id=? AND message_id=?",
            (scene, reply_text, "sent-confirmed" if verified else "sent",
             max(0, int(duration_ms)), time.time(), str(conv_id), str(message_id)),

        )
        con.commit()
    finally:
        con.close()


def mark_failed(message_id: str, conv_id: str, error: str, scene: str = "", reply_text: str = "") -> None:
    con = _conn()
    try:
        con.execute(
            """UPDATE reply_log SET (status,last_step)=(
                   SELECT CASE WHEN is_recovery THEN 'held' ELSE 'failed' END,
                          CASE WHEN is_recovery THEN 'recovery-failed' ELSE 'failed' END
                   FROM (SELECT EXISTS (
                       SELECT 1 FROM reply_recoveries AS recovery
                       WHERE recovery.conv_id=reply_log.conv_id AND recovery.message_id=reply_log.message_id
                         AND recovery.finished_at IS NULL
                   ) AS is_recovery)
               ), error=?, scene=?, reply_text=?, attempts=COALESCE(attempts,0)+1, replied_at=?
               WHERE conv_id=? AND message_id=?""",
            (str(error)[:500], scene, reply_text, time.time(), str(conv_id), str(message_id)),

        )
        con.commit()
    finally:
        con.close()


def mark_unknown(message_id: str, conv_id: str, error: str, scene: str = "",
                 reply_text: str = "", *, partial: bool = False) -> None:
    """回车已按但回读确认不了：结果不明。

    不能记 sent（可能静默丢失），也不能记 failed（下一轮自动补发会把
    可能已经发出的内容再发一遍）。unknown 不参与自动补发，等人工核对。
    """
    con = _conn()
    try:
        con.execute(
            "UPDATE reply_log SET status='unknown', error=?, scene=?, reply_text=?, "
            "last_step=?, attempts=COALESCE(attempts,0)+1, "
            "replied_at=? WHERE conv_id=? AND message_id=?",
            (str(error)[:500], scene, reply_text, "partial" if partial else "unknown",
             time.time(), str(conv_id), str(message_id)),

        )
        con.commit()
    finally:
        con.close()


def mark_skipped(message_id: str, conv_id: str, reason: str) -> None:
    con = _conn()
    try:
        con.execute(
            "UPDATE reply_log SET status='skipped', error=?, last_step='skipped', "
            "replied_at=? WHERE conv_id=? AND message_id=?",
            (str(reason)[:500], time.time(), str(conv_id), str(message_id)),

        )
        con.commit()
    finally:
        con.close()


def merge_reply_turn(conv_id: str, current_id: str, earlier_ids: list[str], turn: str) -> None:
    """Save the merged input and consume its earlier rows in one transaction."""
    with _welcome_conn() as con:
        # Retain the existing column so queued Dify turns survive client updates.
        con.execute("UPDATE reply_log SET dify_turn=? WHERE conv_id=? AND message_id=?", (turn, conv_id, current_id))
        con.executemany(
            "UPDATE reply_log SET status='skipped',error=?,last_step='skipped',replied_at=? "
            "WHERE conv_id=? AND message_id=? AND status IN ('pending','failed')",
            [("同会话合并到本轮回复", time.time(), conv_id, mid) for mid in earlier_ids],
        )


def mark_held(message_id: str, conv_id: str, reason: str, scene: str | None = None) -> None:
    """把一条记录挂成 held（等人工处理）。

    scene 可选：开场失败时要记成「开场」，方便后台按场景筛选。
    2026-11-25 修：开场分支一直按 4 个参数调用，而这里只有 3 个形参，
    导致 TypeError 把「挂起」这个动作本身也炸掉——记录卡在 pending，
    客户既收不到回复也不会进人工队列（Garbo_C 那条就是这样丢的）。
    """
    con = _conn()
    try:
        con.execute(
            "UPDATE reply_log SET status='held', error=?, scene=?, reply_text='', "
            "last_step='held', replied_at=? WHERE conv_id=? AND message_id=?",
            (str(reason)[:500], scene or "知识库", time.time(), str(conv_id), str(message_id)),

        )
        con.commit()
    finally:
        con.close()


def hold_before(cutoff: float) -> int:
    """Keep aged customer inputs available for review. Never touch unknown sends."""
    con = _conn()
    try:
        result = con.execute(
            f"""UPDATE reply_log SET status='held',last_step='held',
               error='消息已超过自动恢复时限，请人工核对'
               WHERE status IN ('pending','failed')
                 AND last_step NOT IN ('recovery-queued','catchup-queued','recipient-blocked','opening-review-queued','{_REVIEWED_TITLE_RECOVERY}')
                 AND msg_time>0 AND msg_time<?""",
            (cutoff,),
        )
        con.commit()
        return result.rowcount
    finally:
        con.close()


def retry_held() -> int:
    con = _conn()
    try:
        cur = con.execute(
            """UPDATE reply_log SET status='pending', error=NULL, replied_at=NULL, last_step='requeued'
               WHERE status='held' AND last_step='held' AND error LIKE 'Agent 暂停，待人工处理：%'
                 AND NOT EXISTS (SELECT 1 FROM reply_recoveries AS recovery
                    WHERE recovery.conv_id=reply_log.conv_id AND recovery.message_id=reply_log.message_id)
                 AND conv_id NOT IN (SELECT conv_id FROM welcome_deliveries WHERE state NOT IN ('sent','cancelled'))"""
        )
        con.commit()
        return cur.rowcount
    finally:
        con.close()


def queue_reply_recovery(conv_id: str, message_id: str, *, reason: str,
                         operator: str, legacy_sent: bool = False, title_recovery: bool = False) -> str:
    """Queue one operator-reviewed message and save its prior state in the same transaction."""
    reason = reason.strip()
    if not conv_id.strip() or not message_id.strip() or not reason or not operator.strip():
        raise ValueError("恢复需要会话编号、消息编号、核对说明和操作者")
    con = _conn()
    try:
        con.execute("BEGIN IMMEDIATE")
        row = con.execute(
            "SELECT id,status,last_step,error,msg_time,in_text,attempts,scene FROM reply_log WHERE conv_id=? AND message_id=?",
            (conv_id, message_id),
        ).fetchone()
        if row is None:
            return "not_found"
        if row["last_step"] in _QUEUED_RECOVERY_STEPS:
            return "already_queued"
        if row["last_step"] == "sending":
            return "in_progress"
        if row["last_step"] == "recipient-blocked":
            return "not_eligible"
        if row["last_step"] == "partial" or (
            row["status"] == "unknown" and _LEGACY_PARTIAL.match(row["error"] or "")
        ):
            return "partial"
        if title_recovery:
            title_failure = row["error"] == _TITLE_FAILURE
            if row["error"] == REVIEWED_TITLE_SHAPE_HOLD:
                title_failure = con.execute(
                    """SELECT 1 FROM reply_recoveries WHERE conv_id=? AND message_id=?
                       AND previous_error=? AND outcome='held' AND outcome_error=?
                       AND finished_at IS NOT NULL LIMIT 1""",
                    (conv_id, message_id, _TITLE_FAILURE, REVIEWED_TITLE_SHAPE_HOLD),
                ).fetchone() is not None
            eligible = (
                not legacy_sent and conv_id.startswith("S:") and row["status"] == "held"
                and row["last_step"] == "held" and row["attempts"] == 0
                and title_failure and row["scene"] != "开场" and (row["msg_time"] or 0) > 0
            )
        else:
            eligible = (row["status"] in ("held", "unknown") if not legacy_sent
                        else row["status"] == "sent" and row["last_step"] != "sent-confirmed")
        if not eligible or not (row["in_text"] or "").strip():
            return "not_eligible"
        if con.execute(
            """SELECT 1 FROM reply_log WHERE conv_id=? AND TRIM(COALESCE(in_text,''))<>''
               AND (COALESCE(msg_time,0),id)>(?,?) LIMIT 1""",
            (conv_id, row["msg_time"] or 0, row["id"]),
        ).fetchone():
            return "superseded"
        if con.execute(
            "SELECT 1 FROM welcome_deliveries WHERE conv_id=? AND state NOT IN ('sent','cancelled')",
            (conv_id,),
        ).fetchone():
            return "welcome_pending"
        if title_recovery:
            blocker = con.execute(
                f"""SELECT 1 FROM reply_log AS selected WHERE id=? AND (
                    {_UNCERTAIN_CONVERSATION_SEND} OR EXISTS (
                        SELECT 1 FROM reply_recoveries AS recovery
                        WHERE recovery.conv_id=selected.conv_id AND recovery.message_id=selected.message_id
                          AND recovery.finished_at IS NULL
                    ))""", (row["id"],),
            ).fetchone()
            if blocker:
                return "not_eligible"
        # Insert the audit after changing the state so the existing trigger can
        # retain it as active until the reviewed recovery runs.
        con.execute(
            "UPDATE reply_log SET status='pending',error=NULL,last_step=? WHERE id=?",
            (_REVIEWED_TITLE_RECOVERY if title_recovery else "recovery-queued", row["id"]),
        )
        con.execute(
            """INSERT INTO reply_recoveries
               (conv_id,message_id,operator,reason,previous_status,previous_error,requested_at)
               VALUES (?,?,?,?,?,?,?)""",
            (conv_id, message_id, operator, reason, row["status"], row["error"], time.time()),
        )
        con.commit()
        return "queued"
    finally:
        con.close()


def recover_interrupted_replies() -> None:
    """Called under the sender's single-instance lock before processing new input."""
    con = _conn()
    try:
        con.execute("UPDATE reply_log SET last_step='unknown' WHERE status='unknown' AND last_step='sending'")
        con.execute("UPDATE opening_cards SET state='unknown',error='位置卡发送中断，需核对实际落点' WHERE state='sending'")
        con.commit()
    finally:
        con.close()


def skip_superseded_reply_recoveries() -> int:
    con = _conn()
    try:
        result = con.execute(_SKIP_SUPERSEDED_RECOVERY, (time.time(),))
        con.commit()
        return result.rowcount
    finally:
        con.close()


def recent_reply_recoveries(limit: int = 20) -> list[dict]:
    con = _conn()
    try:
        return [dict(row) for row in con.execute("SELECT * FROM reply_recoveries ORDER BY id DESC LIMIT ?", (limit,))]
    finally:
        con.close()


def welcome(conv_id: str) -> dict | None:
    with _welcome_conn() as con:
        row = con.execute("SELECT * FROM welcome_deliveries WHERE conv_id=?", (conv_id,)).fetchone()
    if row is None:
        return None
    return {**dict(row), "parts": json.loads(row["parts_json"])}


def active_welcomes() -> list[dict]:
    """Return original source rows even when the ordinary queue merged/held them."""
    with _welcome_conn() as con:
        return [dict(row) for row in con.execute(
            "SELECT r.*,w.state AS welcome_state FROM welcome_deliveries w "
            "JOIN reply_log r ON r.message_id=w.trigger_id WHERE w.state NOT IN ('sent','cancelled') "
            "ORDER BY r.msg_time,r.id")]


def welcome_history(limit: int = 20) -> list[dict]:
    with _welcome_conn() as con:
        return [dict(row) for row in con.execute(
            "SELECT w.*,r.conv_name FROM welcome_deliveries w JOIN reply_log r ON r.message_id=w.trigger_id "
            "ORDER BY w.updated_at DESC LIMIT ?", (limit,))]


def begin_welcome(conv_id: str, trigger_id: str, consume_trigger: bool) -> None:
    # Commit before HTTP: a crash after server-side stage advancement is unknown,
    # never an invitation to generate a different welcome or ordinary answer.
    with _welcome_conn() as con:
        con.execute("INSERT INTO welcome_deliveries(conv_id,trigger_id,state,consume_trigger,updated_at) "
                    "VALUES (?,?,'preparing',?,?)", (conv_id, trigger_id, int(consume_trigger), time.time()))


def save_welcome(conv_id: str, text: str, parts: list[str]) -> None:
    if not text.strip() or not parts or any(not isinstance(p, str) or not p.strip() for p in parts):
        raise ValueError("Invalid welcome snapshot")
    with _welcome_conn() as con:
        cur = con.execute("UPDATE welcome_deliveries SET reply_text=?,parts_json=?,state='ready',updated_at=? "
                          "WHERE conv_id=? AND state='preparing'", (text, json.dumps(parts, ensure_ascii=False), time.time(), conv_id))
        if cur.rowcount != 1:
            raise ValueError("Welcome is not preparing")
        con.execute("UPDATE reply_log SET scene='首句',reply_text=?,status='pending',error=NULL "
                    "WHERE conv_id=? AND message_id=(SELECT trigger_id FROM welcome_deliveries WHERE conv_id=?)",
                    (text, conv_id, conv_id))


def begin_welcome_part(conv_id: str, index: int) -> None:
    with _welcome_conn() as con:
        cur = con.execute("UPDATE welcome_deliveries SET state='sending',error='',updated_at=? "
                          "WHERE conv_id=? AND state='ready' AND next_part=?", (time.time(), conv_id, index))
        if cur.rowcount != 1:
            raise ValueError("Welcome part is not ready")


def fail_welcome(conv_id: str, reason: str, *, unknown: bool) -> None:
    with _welcome_conn() as con:
        state = 'held' if unknown else 'ready'
        cur = con.execute("UPDATE welcome_deliveries SET state=?,error=?,updated_at=? "
                          "WHERE conv_id=? AND state NOT IN ('sent','cancelled')", (state, reason[:500], time.time(), conv_id))
        if cur.rowcount != 1:
            return
        con.execute("UPDATE reply_log SET status=?,scene='首句',error=?,replied_at=? "
                    "WHERE conv_id=? AND message_id=(SELECT trigger_id FROM welcome_deliveries WHERE conv_id=?)",
                    ('held' if unknown else 'failed', reason[:500], time.time(), conv_id, conv_id))


def confirm_welcome_part(conv_id: str, index: int) -> bool:
    with _welcome_conn() as con:
        con.execute('BEGIN IMMEDIATE')
        row = con.execute("SELECT * FROM welcome_deliveries WHERE conv_id=?", (conv_id,)).fetchone()
        if row is None or row['state'] != 'sending' or row['next_part'] != index:
            raise ValueError("Welcome part has no matching attempt")
        complete = index + 1 == len(json.loads(row['parts_json']))
        con.execute("UPDATE welcome_deliveries SET next_part=?,state=?,error='',updated_at=? WHERE conv_id=?",
                    (index+1, 'sent' if complete else 'ready', time.time(), conv_id))
        if complete:
            if row['consume_trigger']:
                con.execute("UPDATE reply_log SET status='sent',scene='首句',reply_text=?,error=NULL,replied_at=? "
                            "WHERE conv_id=? AND message_id=?",
                            (row['reply_text'], time.time(), conv_id, row['trigger_id']))
            else:
                # A business question used to start the welcome must still be answered.
                con.execute("UPDATE reply_log SET status='pending',scene=NULL,reply_text=NULL,error=NULL,replied_at=NULL "
                            "WHERE conv_id=? AND message_id=?",
                            (conv_id, row['trigger_id']))
        return complete


def recover_welcomes() -> None:
    """Only call from the single sender, never from a concurrent --list command."""
    with _welcome_conn() as con:
        rows = con.execute("SELECT conv_id FROM welcome_deliveries WHERE state IN ('preparing','sending')").fetchall()
    for row in rows:
        fail_welcome(row['conv_id'], '首句生成或发送被中断，结果未知；请核对后处理，勿直接重发', unknown=True)


def resolve_welcome(conv_id: str, confirmed_parts: int) -> None:
    """Explicit operator reconciliation; does not send or regenerate any content."""
    with _welcome_conn() as con:
        con.execute('BEGIN IMMEDIATE')
        row = con.execute("SELECT * FROM welcome_deliveries WHERE conv_id=?", (conv_id,)).fetchone()
        parts = json.loads(row['parts_json']) if row else []
        if (row is None or row['state'] != 'held' or not parts or
                not row['next_part'] <= confirmed_parts <= min(len(parts), row['next_part'] + 1)):
            raise ValueError('只能核对暂停首句的当前一段；没有原文时不能重新生成')
        complete = confirmed_parts == len(parts)
        con.execute("UPDATE welcome_deliveries SET next_part=?,state=?,error='',updated_at=? WHERE conv_id=?",
                    (confirmed_parts, 'sent' if complete else 'ready', time.time(), conv_id))
        if complete and row['consume_trigger']:
            con.execute("UPDATE reply_log SET status='sent',scene='首句',reply_text=?,error=NULL,replied_at=? "
                        "WHERE conv_id=? AND message_id=?",
                        (row['reply_text'], time.time(), conv_id, row['trigger_id']))
        else:
            con.execute("UPDATE reply_log SET status='pending',error=NULL WHERE conv_id=? AND message_id=?",
                        (conv_id, row['trigger_id']))


def cancel_welcomes() -> None:
    with _welcome_conn() as con:
        con.execute("UPDATE welcome_deliveries SET state='cancelled',error='手动 reset',updated_at=? "
                    "WHERE state NOT IN ('sent','cancelled')", (time.time(),))


def begin_manual_command(server: str, device_code: str, command_id: str, lease_token: str, *, purpose: str = "") -> bool:
    """Commit an unknown outcome before input; a known attempt never sends twice."""
    con = _conn()
    try:
        con.execute("BEGIN IMMEDIATE")
        previous = con.execute(
            "SELECT status,lease_token FROM manual_commands WHERE server=? AND device_code=? AND command_id=?",
            (server, device_code, command_id),
        ).fetchall()
        if any(row["lease_token"] == lease_token or row["status"] != "failed" for row in previous):
            return False
        now = time.time()
        con.execute(
            "INSERT INTO manual_commands(server,device_code,command_id,lease_token,created_at,updated_at,purpose) VALUES (?,?,?,?,?,?,?)",
            (server, device_code, command_id, lease_token, now, now, purpose),
        )
        con.commit()
        return True
    finally:
        con.close()


def finish_manual_command(server: str, device_code: str, command_id: str, lease_token: str,
                          status: str, message_id: str = "", *, error: str = "") -> None:
    if status not in ("unknown", "succeeded", "failed") or (status == "succeeded" and not message_id.strip()):
        raise ValueError("Invalid manual command outcome")
    con = _conn()
    try:
        cur = con.execute(
            "UPDATE manual_commands SET status=?,message_id=?,error=?,updated_at=? "
            "WHERE server=? AND device_code=? AND command_id=? AND lease_token=? AND status='unknown' AND receipt_state='pending'",
            (status, message_id, error[:200], time.time(), server, device_code, command_id, lease_token),
        )
        if cur.rowcount != 1:
            raise ValueError("Manual command attempt is missing or already finalized")
        con.commit()
    finally:
        con.close()


def pending_manual_receipts(server: str, device_code: str, limit: int = 50) -> list[dict]:
    con = _conn()
    try:
        return [dict(row) for row in con.execute(
            "SELECT * FROM manual_commands WHERE server=? AND device_code=? AND receipt_state='pending' "
            "ORDER BY CASE WHEN purpose='recontact' THEN 1 ELSE 0 END,created_at,command_id LIMIT ?", (server, device_code, limit),
        )]
    finally:
        con.close()


def mark_manual_receipt(server: str, device_code: str, command_id: str, lease_token: str,
                        receipt_state: str, error: str = "") -> None:
    if receipt_state not in ("acked", "rejected"):
        raise ValueError("Invalid receipt state")
    con = _conn()
    try:
        con.execute(
            "UPDATE manual_commands SET receipt_state=?,error=COALESCE(NULLIF(?,''),error),updated_at=? "
            "WHERE server=? AND device_code=? AND command_id=? AND lease_token=?",
            (receipt_state, error[:200], time.time(), server, device_code, command_id, lease_token),
        )
        con.commit()
    finally:
        con.close()


def recent_manual_receipts(limit: int = 20) -> list[dict]:
    """Operator output deliberately omits execution lease tokens."""
    con = _conn()
    try:
        return [dict(row) for row in con.execute(
            "SELECT command_id,status,receipt_state,error FROM manual_commands "
            "ORDER BY CASE receipt_state WHEN 'pending' THEN 0 WHEN 'rejected' THEN 1 ELSE 2 END,updated_at DESC LIMIT ?", (limit,),
        )]
    finally:
        con.close()


def manual_receipt_counts(server: str, device_code: str) -> dict[str, int]:
    con = _conn()
    try:
        return {row["receipt_state"]: row["n"] for row in con.execute(
            "SELECT receipt_state,COUNT(*) n FROM manual_commands WHERE server=? AND device_code=? GROUP BY receipt_state",
            (server, device_code),
        )}
    finally:
        con.close()


def sent_count(conv_id: str) -> int:
    """该会话已成功回复过几次 —— 决定下一次回 '1' 还是 '233'。"""
    con = _conn()
    try:
        return int(
            con.execute(
                "SELECT COUNT(*) FROM reply_log WHERE conv_id=? AND status='sent'",
                (conv_id,),
            ).fetchone()[0]
        )
    finally:
        con.close()


def opening_sent(conv_id: str) -> bool:
    """该会话是否真的发过开场白。

    2026-11-24：`_is_first_contact` 原来用 sent_count>0 判断「已打过招呼」，
    只要回过任何一句话就把会话记进 greeted，导致换账号后那批只被 AI 回过
    几句、从没收到岗位信息开场白的客户永远收不到开场白。改判定依据为
    「有没有 scene='开场' 的 sent 记录」。
    """
    con = _conn()
    try:
        return con.execute(
            """SELECT 1 FROM reply_log WHERE conv_id=? AND scene='开场' AND status='sent'
               UNION ALL SELECT 1 FROM opening_cards WHERE conv_id=? LIMIT 1""",
            (str(conv_id), str(conv_id)),
        ).fetchone() is not None
    finally:
        con.close()


def known_message_ids() -> set[str]:
    con = _conn()
    try:
        return {r[0] for r in con.execute("SELECT message_id FROM reply_log")}
    finally:
        con.close()


def stats() -> dict:
    con = _conn()
    try:
        rows = con.execute("SELECT status, COUNT(*) FROM reply_log GROUP BY status").fetchall()
        out = {r[0]: r[1] for r in rows}
        out["total"] = sum(out.values())
        return out
    finally:
        con.close()


def recent(limit: int = 10) -> list[dict]:
    con = _conn()
    try:
        rows = con.execute(
            "SELECT * FROM reply_log WHERE message_id NOT LIKE 'opening:%' ORDER BY id DESC LIMIT ?", (limit,)
        ).fetchall()
        return [dict(r) for r in rows]
    finally:
        con.close()


if __name__ == "__main__":
    init()
    print("表已就绪:", DB_PATH)
    print("统计:", stats())
    for r in recent(8):
        t = time.strftime("%m-%d %H:%M:%S", time.localtime(r["msg_time"] or 0))
        print(f"  [{r['status']:8s}] {t}  {(r['conv_name'] or '')[:14]:16s} "
              f"{(r['in_text'] or '')[:18]!r} -> {r['reply_text'] or '-'}"
              + (f"  err={r['error'][:30]}" if r["error"] else ""))
