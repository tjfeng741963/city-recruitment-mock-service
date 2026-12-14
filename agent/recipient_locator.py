"""用企微本地未读游标判定「我此刻打开的是哪个会话」。

为什么需要这个模块
------------------
键鼠发送的前置条件是「确认现在前台会话就是目标客户」。原来的唯一手段是
按名字搜索：`_recipient_search_term()` 从昵称里挑一个足够长的词当搜索键。
昵称是单字（`丰`）、纯符号（`-`、`?`）、纯 emoji（`🐟`）时挑不出词，
`_sequence_block_reason()` 直接判 `_RECIPIENT_BLOCKED`——整条不发。

名字是客户起的，我们改不了；`unread_conversation_table` 是企微自己写的，
不会因为客户改名而失效。打开一个会话是有副作用的：未读数归零、
`current_cursor` 推进。把这个副作用读出来，就是一份不依赖名字的
「我现在打开的是谁」的证据。

边界
----
- 纯读：只 `SELECT`，不写库、不按键、不发送。
- 读不到一律当作「无法证明」（返回 False / 空集合），绝不猜。
- 遇到 `unread` 变大必须判否：那是发送窗口里客户又发来一条新消息，
  不是我们打开了它。
"""
from __future__ import annotations

from typing import Any

UNREAD_TABLE = "unread_conversation_table"

# 会话列表前多少行算「还在手边」。企微置顶 + 最近消息排序，没被顶下去就点得到。
DEFAULT_WINDOW = 30


def _int(value: Any) -> int:
    try:
        return int(value or 0)
    except (TypeError, ValueError):
        return 0


def _rows(store: Any, sql: str) -> list[Any]:
    """只读查询；连不上、没这张表、行格式异常都退化成空列表。"""
    try:
        connection = store._conn("session.db")
    except Exception:  # noqa: BLE001 - 读不到就等于没有证据
        return []
    if connection is None:
        return []
    try:
        return connection.execute(sql).fetchall()
    except Exception:  # noqa: BLE001 - 企微不同版本可能没有这张表
        return []
    finally:
        try:
            connection.close()
        except Exception:  # noqa: BLE001
            pass


def cursor_snapshot(store: Any) -> dict[str, tuple[int, int, int]]:
    """cid -> (begin_cursor, current_cursor, unread_count)。

    `unread_count == 0` 的已读会话同样收进来：重新打开一条已读会话时未读
    一直是 0，只能靠 `current_cursor` 推进来确认。
    """
    snapshot: dict[str, tuple[int, int, int]] = {}
    rows = _rows(
        store,
        f"SELECT conversation_id, begin_cursor, current_cursor, unread_count FROM {UNREAD_TABLE}",
    )
    for row in rows:
        try:
            cid = str(row["conversation_id"] or "")
        except (KeyError, IndexError, TypeError):
            continue
        if not cid:
            continue
        snapshot[cid] = (
            _int(row["begin_cursor"]),
            _int(row["current_cursor"]),
            _int(row["unread_count"]),
        )
    return snapshot


def unread_targets(store: Any) -> set[str]:
    """未读数大于 0 的会话——客户在等我们回的那批。"""
    return {cid for cid, (_, _, unread) in cursor_snapshot(store).items() if unread > 0}


def advanced(before: dict[str, tuple[int, int, int]],
             after: dict[str, tuple[int, int, int]],
             cid: str) -> bool:
    """打开动作之后，`cid` 的游标是否真的动了。

    判定顺序有讲究：
    1. 任一侧缺这条 → 无法证明，判否。
    2. 未读变大 → 期间进了新消息，归因不明，判否（这条最容易被写漏）。
    3. 未读从有到无 → 我们读掉了它，判真。
    4. 否则看 `current_cursor` 是否前进（已读会话被重新打开走这条）。
    """
    previous = before.get(cid)
    current = after.get(cid)
    if previous is None or current is None:
        return False
    _, previous_cursor, previous_unread = previous
    _, current_cursor, current_unread = current
    if current_unread > previous_unread:
        return False
    if previous_unread > 0 and current_unread == 0:
        return True
    return current_cursor > previous_cursor


def has_route(store: Any, cid: str, *, window: int = DEFAULT_WINDOW) -> bool:
    """这个会话现在能不能不靠昵称找到：有未读，或者还在会话列表前 window 行内。

    两者都不满足说明它早就被顶到列表深处了，自动补发找不到它——
    这时候老实交人工，比在列表里瞎翻安全。
    """
    if not cid:
        return False
    if cid in unread_targets(store):
        return True
    try:
        sessions = store.sessions(limit=window)
    except Exception:  # noqa: BLE001
        return False
    if not isinstance(sessions, list):
        return False
    return any(
        isinstance(session, dict) and str(session.get("id") or "") == cid
        for session in sessions
    )
