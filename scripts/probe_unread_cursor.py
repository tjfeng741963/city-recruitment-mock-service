#!/usr/bin/env python
"""只读探针：验证「在企微里点开一个会话」会不会改动 unread_conversation_table。

为什么必须先跑它
----------------
`agent/recipient_locator.py` 的全部判据都建立在「打开会话 → 未读游标变化」
这一个假设上。这条没有实机证据，方案就是空中楼阁。跑完再决定要不要接线。

用法（把本文件放到 `C:\\agent` 目录下，客户端可以照常运行）：

    python probe_unread_cursor.py snapshot     # 1. 点开会话之前
    # 2. 手动在企微左侧会话列表里点开一个【你确定是哪个客户】的会话，不要发消息
    python probe_unread_cursor.py diff         # 3. 点开之后

结论怎么读
----------
- 只有你点开的那一条变了 → 方案成立，可以接进发送前确权。
- 变化的行不止一条（比如全表一起刷新）→ 判据要收窄，只能认 unread 归零。
- 一行都没变 → 方案作废，退回「用客户消息正文当搜索键」。

本脚本只 SELECT：不写企微的库、不按键、不联网。除了一个本地快照 JSON，
不产生任何文件。
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

SNAPSHOT = Path.cwd() / ".probe_unread_snapshot.json"

QUERY = (
    "SELECT conversation_id, begin_cursor, current_cursor, unread_count "
    "FROM unread_conversation_table"
)
NAMES = "SELECT id, name FROM conversation_table"

NAMES_CACHE: dict[str, str] = {}


def read_snapshot() -> dict[str, list[int]]:
    """从企微本机库读一份未读游标快照。复用 wecom_io_core，避免另写解密。"""
    try:
        from wecom_io_core.store import Store
    except ImportError as exc:
        raise SystemExit(
            f"导入 wecom_io_core 失败：{exc}\n本脚本必须放在 C:\\agent 目录下运行。"
        ) from exc

    try:
        store = Store()
    except Exception as exc:  # noqa: BLE001 - 找不到数据目录/密钥都是可预期的
        raise SystemExit(f"打开企微本地库失败：{exc}") from exc

    connection = store._conn("session.db")
    if connection is None:
        raise SystemExit("读不到 session.db，确认企微已登录且数据目录可访问。")
    try:
        rows = connection.execute(QUERY).fetchall()
        names = {
            str(row[0] or ""): str(row[1] or "")
            for row in connection.execute(NAMES).fetchall()
        }
    except Exception as exc:  # noqa: BLE001
        raise SystemExit(f"读取失败（该版本可能没有未读游标表）：{exc}") from exc
    finally:
        connection.close()

    snapshot: dict[str, list[int]] = {}
    for row in rows:
        cid = str(row[0] or "")
        if not cid:
            continue
        snapshot[cid] = [int(row[1] or 0), int(row[2] or 0), int(row[3] or 0)]
    if not snapshot:
        print("未读游标表是空的（可能所有会话都已读）。先让一个客户发条消息再试。")

    NAMES_CACHE.update(names)
    return snapshot


def cmd_snapshot() -> int:
    snapshot = read_snapshot()
    SNAPSHOT.write_text(
        json.dumps({"rows": snapshot, "names": NAMES_CACHE}, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
    print(f"已记录 {len(snapshot)} 条会话的游标 → {SNAPSHOT.name}")
    print("现在去企微里点开目标会话（不要发消息），然后运行：")
    print(f"    {Path(sys.argv[0]).name} diff")
    return 0


def cmd_diff() -> int:
    if not SNAPSHOT.is_file():
        print(f"没有找到快照 {SNAPSHOT.name}，先运行 snapshot。", file=sys.stderr)
        return 2
    saved = json.loads(SNAPSHOT.read_text(encoding="utf-8"))
    before: dict[str, list[int]] = saved.get("rows") or {}
    NAMES_CACHE.update(saved.get("names") or {})
    after = read_snapshot()

    changed = [cid for cid in sorted(set(before) | set(after)) if before.get(cid) != after.get(cid)]

    if not changed:
        print("没有任何一条发生变化。")
        print("→ 结论：这个企微版本打开会话不写未读游标，本方案作废，改用消息正文搜索。")
        return 0

    print(f"发生变化 {len(changed)} 条：")
    print(f"{'会话':<26} {'name':<14} {'before':<26} {'after':<26}")
    for cid in changed:
        name = (NAMES_CACHE.get(cid) or "")[:12]
        print(f"{cid[:24]:<26} {name:<14} {str(before.get(cid)):<26} {str(after.get(cid)):<26}")

    print()
    if len(changed) == 1:
        print("→ 只有一条变化：如果它就是你点开的那个会话，方案成立。")
    else:
        print("→ 多条同时变化：不能只看「有没有变」，判据要收窄到")
        print("   「未读从 >0 变成 0」或「current_cursor 单独推进」。")
    return 0


def main(argv: list[str]) -> int:
    if len(argv) == 2 and argv[1] == "snapshot":
        return cmd_snapshot()
    if len(argv) == 2 and argv[1] == "diff":
        return cmd_diff()
    print(__doc__)
    print("用法：python probe_unread_cursor.py snapshot | diff")
    return 1


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
