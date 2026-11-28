"""AgentSession：每个客户一个标准智能体上下文（session）。

借鉴 DeepSeek Harness 的 session/context 设计（只借思想，不引依赖）：
- 一个会话 = 一个**持久的轮次累积对象** [{role, content, ts}]，不是每次请求孤立处理：
  我方发出去的每一段（话术/卡片/追问）都是 assistant 轮次，客户每条消息是 user 轮次
- 压缩策略取最简版（compaction-basic 的思想）：只保留最近 N 条，更早的丢弃
- **打回的草稿不入上下文**——客户没收到的东西不存在，只入最终发出的

持久化复用 flow 会话的事件日志（flow_events，append-only，**不建新表**）：
- inbound 事件 → user 轮次（api_flow.flow_answer 每轮落库）
- reply 事件   → assistant 轮次（实际发出的文本，含话术/卡片段）
- reset 事件   → 上下文清空（与 stage/slots 投影同一条规则）
"""

from __future__ import annotations

import json
from datetime import datetime
from typing import Any

from sqlalchemy.ext.asyncio import AsyncSession

from . import flow_session as store

# 最简压缩：上下文只保留最近 12 条轮次（约 6 个来回），更早的丢弃
TRANSCRIPT_LIMIT = 12


def _ts_of(event: Any) -> str:
    ts = getattr(event, "created_at", None)
    return ts.isoformat() if hasattr(ts, "isoformat") else ""


def build_transcript(events: list[Any]) -> list[dict[str, str]]:
    """事件流 → 轮次累积。纯函数，可单测。

    与 flow_session.project 的分工：project 算 stage/slots（业务状态），
    这里投影对话本身（智能体上下文）。同一条事件日志，两种读法。
    """
    transcript: list[dict[str, str]] = []
    for event in events:
        if event.type == store.EVENT_RESET:
            transcript.clear()
            continue
        try:
            body = json.loads(event.body or "{}")
        except json.JSONDecodeError:
            continue
        if event.type == store.EVENT_INBOUND:
            text = str(body.get("text") or "").strip()
            if text:
                transcript.append(
                    {"role": "user", "content": text, "ts": _ts_of(event)}
                )
        elif event.type == store.EVENT_REPLY:
            text = str(body.get("text") or "").strip()
            if text:
                transcript.append(
                    {"role": "assistant", "content": text, "ts": _ts_of(event)}
                )
    return transcript


def surface(
    transcript: list[dict[str, str]], limit: int | None = None
) -> list[dict[str, str]]:
    """压缩投影：只保留最近 limit 条轮次（超出丢弃，不做摘要）。"""
    keep = int(limit or TRANSCRIPT_LIMIT)
    if len(transcript) <= keep:
        return list(transcript)
    return list(transcript[-keep:])


async def load_transcript(
    session: AsyncSession, session_key: str, limit: int | None = None
) -> list[dict[str, str]]:
    """从事件日志读某客户的上下文；空会话 → []。"""
    events = await store.load_events(session, session_key)
    return surface(build_transcript(events), limit)


def _stamp(value: Any) -> str:
    """ISO 时间裁成「MM-DD HH:MM」。解析不了就留空，不猜。"""
    text = str(value or "").strip()
    if not text:
        return ""
    try:
        return datetime.fromisoformat(text.replace("Z", "+00:00")).strftime("%m-%d %H:%M")
    except ValueError:
        return ""


def transcript_lines(transcript: list[dict[str, str]]) -> str:
    """给 Prompt 的投影：「[MM-DD HH:MM] 客户：…／你：…」逐轮排列。

    必须带时间：没有时间戳时模型分不清「刚才」和「上周」，会把历史里的日期
    当成今天，回复里就冒出与当前日期矛盾的「明天/后天」。
    """
    lines: list[str] = []
    for item in transcript:
        who = "客户" if item.get("role") == "user" else "你"
        stamp = _stamp(item.get("ts") or item.get("at") or item.get("sent_at"))
        content = item.get("content")
        lines.append(f"[{stamp}] {who}：{content}" if stamp else f"{who}：{content}")
    return "\n".join(lines)


def merge_client_history(
    server_transcript: list[dict[str, str]],
    client_history: list[dict[str, str]] | None,
    limit: int | None = None,
) -> list[dict[str, str]]:
    """客户端带了聊天记录就以它为准，否则退回服务端事件投影。

    为什么客户端优先：服务端投影只含经 /flow/answer 转发的轮次，键鼠人工
    回复、失败补发、多段回复的后半段都不在 events 里；客户端本地
    message.db 才是聊天真相（2026-11-16 客户要求「按聊天记录的流程回复」）。

    客户端格式 {"role": customer|agent, "text": ...}，这里统一成服务端的
    user/assistant + content，坏行（空文本/未知角色）直接丢弃。
    纯函数，可单测。
    """
    rows: list[dict[str, str]] = []
    role_map = {"customer": "user", "user": "user", "agent": "assistant", "assistant": "assistant"}
    for item in client_history or []:
        text = str(item.get("text") or "").strip()
        role = role_map.get(str(item.get("role") or ""))
        if not text or role is None:
            continue
        rows.append({"role": role, "content": text[:500]})
    if not rows:
        return list(server_transcript)
    return surface(rows, limit)
