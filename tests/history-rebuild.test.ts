import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildServer } from "../src/server.js";
import {
  buildOrchestration,
  MAX_HISTORY_ENTRIES,
  rebuildHistory,
  type DialogueItem,
  type MessageFlowRow,
} from "../src/modules/agent/agent-orchestrator.js";

// 多轮历史重建（src/modules/agent/agent-orchestrator.ts rebuildHistory）
//
// 生产问题：agent_session 只记成功轮次，失败/跳过的客户消息进不了上下文。
// 这里锁住「以 agent_messages 为时间轴主线 + assistant 回灌完整 JSON 信封」的约定。

const BASE = Date.parse("2026-12-01T00:00:00.000Z");
const at = (minute: number) => new Date(BASE + minute * 60_000).toISOString();

function inbound(content: string, minute: number, id = minute): MessageFlowRow {
  return { id, direction: "inbound", content, created_at: at(minute) };
}

function outbound(content: string, minute: number, id = minute): MessageFlowRow {
  return { id, direction: "outbound", content, created_at: at(minute) };
}

describe("rebuildHistory 历史重建", () => {
  it("保留无正文的登记和确认，不能吞掉同一分钟的真实出站", () => {
    const progress: DialogueItem = { role: "agent", at: at(2), reply: {
      messages: [], capture: { name: "李小林" }, interview: { confirmed: true, time: "10:00" },
    } };
    for (const rows of [[], [inbound("我能来", 1), outbound("请带证件", 2)]]) {
      const history = rebuildHistory({ sessionEntries: [progress], messages: rows });
      const { messages } = buildOrchestration({ persona: "", facts: {}, history, input: "好" });
      const replies = messages.filter(m => m.role === "assistant").map(m => JSON.parse(m.content));
      expect(replies).toContainEqual(expect.objectContaining(progress.reply!));
      if (rows.length) expect(replies).toContainEqual(expect.objectContaining({
        messages: [{ type: "text", content: "请带证件" }],
      }));
    }
  });

  it("历史超过 80 条时只保留最后 80 条", () => {
    const messages: MessageFlowRow[] = [];
    for (let i = 0; i < 100; i += 1) messages.push(inbound(`消息${i}`, i));
    const history = rebuildHistory({ sessionEntries: [], messages });
    expect(history).toHaveLength(MAX_HISTORY_ENTRIES);
    expect(history[0].text).toBe("消息20");
    expect(history[history.length - 1].text).toBe("消息99");
  });

  it("客户消息在 agent_messages 有、agent_session 没有（失败轮次）也能进历史", () => {
    // 李升分两条发姓名和手机号，第一条那一轮 AI 失败没写 session。
    const sessionEntries: DialogueItem[] = [
      { role: "agent", at: at(2), reply: { messages: [{ type: "text", content: "手机号收到。" }] } },
    ];
    const messages = [inbound("我叫李升", 0), inbound("13800138000", 1), outbound("手机号收到。", 2)];
    const history = rebuildHistory({ sessionEntries, messages });
    const customerTexts = history.filter((item) => item.role === "customer").map((item) => item.text);
    expect(customerTexts).toEqual(["我叫李升", "13800138000"]);
  });

  it("同一条客户消息不会重复出现", () => {
    // 流水和 session 中的同一条原话只保留一次。
    const sessionEntries: DialogueItem[] = [
      { role: "customer", text: "你好", at: at(0) },
      { role: "agent", at: at(1), reply: { messages: [{ type: "text", content: "你好，在的。" }] } },
    ];
    const messages = [inbound("你好", 0), outbound("你好，在的。", 1)];
    const history = rebuildHistory({ sessionEntries, messages });
    expect(history.filter((item) => item.role === "customer" && item.text === "你好")).toHaveLength(1);
  });

  it("分段报名的姓名尚未同步时，问手机号仍能接上原话", () => {
    const sessionEntries: DialogueItem[] = [
      { role: "customer", text: "你好\n我叫李深", at: at(1) },
      { role: "agent", at: at(2), reply: { messages: [{ type: "text", content: "请发手机号。" }] } },
    ];
    const input = "13800138000";
    const messages = [inbound("你好", 0), outbound("请发手机号。", 2), inbound(input, 3)];
    const history = rebuildHistory({ sessionEntries, messages, input });
    const { messages: prompt } = buildOrchestration({ persona: "招聘顾问", facts: {}, history, input });
    const userText = prompt.filter((item) => item.role === "user").map((item) => item.content).join("\n");
    expect(history.filter((item) => item.role === "customer").map((item) => item.text)).toEqual(["你好", "我叫李深"]);
    expect(userText).toContain("我叫李深");
    expect(userText.match(/13800138000/g)).toHaveLength(1);
  });

  it.each([
    [3, [1, 3]],
    [1, [1, 4]],
  ])("相同短回复只和时间最近的旧来信去重（同步时间为 %i）", (synced, remaining) => {
    const sessionEntries: DialogueItem[] = [
      { role: "customer", text: "行", at: at(1) },
      { role: "customer", text: "行", at: at(4) },
    ];
    const messages = [outbound("可以参加吗？", 0), inbound("行", synced), inbound("行", 5)];
    const history = rebuildHistory({ sessionEntries, messages, input: "行" });
    expect(history.filter((item) => item.role === "customer").map((item) => item.at)).toEqual(remaining.map(at));
  });

  it("已同步的整条多行报名消息不拆开或重复", () => {
    const content = "我叫李深\n手机 13800138000";
    const sessionEntries: DialogueItem[] = [{ role: "customer", text: content, at: at(1) }];
    const messages = [inbound(content, 0), outbound("资料已收到。", 2)];
    const history = rebuildHistory({ sessionEntries, messages });
    expect(history.filter((item) => item.role === "customer").map((item) => item.text)).toEqual([content]);
  });

  it("assistant 轮次匹配上时回灌完整 JSON 信封，capture/interview 仍在", () => {
    const sessionEntries: DialogueItem[] = [
      {
        role: "agent",
        at: at(1),
        reply: {
          messages: [{ type: "text", content: "收到，已记录。" }],
          capture: { name: "李升", phone: "13800138000" },
          interview: { date: "2026-12-05", time: "10:00", confirmed: true },
        },
      },
    ];
    const messages = [inbound("我叫李升 13800138000", 0), outbound("收到，已记录。", 1)];
    const history = rebuildHistory({ sessionEntries, messages });
    const agent = history.find((item) => item.role === "agent");
    expect(agent?.reply?.capture).toMatchObject({ name: "李升", phone: "13800138000" });
    expect(agent?.reply?.interview).toMatchObject({ date: "2026-12-05", confirmed: true });

    // 防 2026-11-17 回归：拼进模型上下文后信封里必须还能看到这两个字段。
    const { messages: prompt } = buildOrchestration({ persona: "招聘顾问", facts: {}, history, input: "下一步" });
    const assistant = prompt.filter((item) => item.role === "assistant").map((item) => item.content).join("\n");
    expect(assistant).toContain('"capture"');
    expect(assistant).toContain('"name":"李升"');
    expect(assistant).toContain('"interview"');
    expect(assistant).toContain('"confirmed":true');
  });

  it("匹配不上 assistant JSON 时退化成纯文本信封，不报错", () => {
    const messages = [inbound("在吗", 0), outbound("在的，请问找什么工作？", 1)];
    const history = rebuildHistory({ sessionEntries: [], messages });
    const agent = history.find((item) => item.role === "agent");
    expect(agent?.text).toBe("在的，请问找什么工作？");
    expect(agent?.reply).toBeUndefined();
    const { messages: prompt } = buildOrchestration({ persona: "招聘顾问", facts: {}, history, input: "工厂" });
    expect(prompt.some((item) => item.role === "assistant" && item.content.includes("在的，请问找什么工作？"))).toBe(true);
  });

  it("历史顺序严格按时间升序（输入乱序也会排好）", () => {
    const messages = [
      outbound("第三句", 4, 4),
      inbound("第二句", 3, 3),
      outbound("第一句", 1, 1),
      inbound("第零句", 0, 0),
    ];
    const history = rebuildHistory({ sessionEntries: [], messages });
    const times = history.map((item) => Date.parse(String(item.at)));
    expect(times).toEqual([...times].sort((a, b) => a - b));
    expect(history.map((item) => item.text)).toEqual(["第零句", "第一句", "第二句", "第三句"]);
  });

  it("历史不以 assistant 开头：截断后首条是 agent 时多带一条更早的 user", () => {
    // 81 条：C0 A0 C1 A1 … C39 A39 C40。取最后 80 条会从 A0 开始，
    // 应把紧挨着的 C0 一起带上，结果仍是 81 条、以客户开头。
    const messages: MessageFlowRow[] = [];
    let minute = 0;
    for (let i = 0; i < 40; i += 1) {
      messages.push(inbound(`客户${i}`, minute));
      minute += 1;
      messages.push(outbound(`回复${i}`, minute));
      minute += 1;
    }
    messages.push(inbound("客户40", minute));
    const history = rebuildHistory({ sessionEntries: [], messages });
    expect(history).toHaveLength(MAX_HISTORY_ENTRIES + 1);
    expect(history[0].role).toBe("customer");
    expect(history[0].text).toBe("客户0");
  });
});

describe("agent_session 写入约定", () => {
  let app: FastifyInstance;
  let admin: Record<string, string>;
  let positionId: number;
  const saved = { ...process.env };

  beforeEach(async () => {
    process.env.REA_DATABASE_PATH = ":memory:";
    process.env.REA_MESSAGE_CHANNEL_PROVIDER = "bridge";
    process.env.REA_DIFY_PROVIDER = "mock";
    delete process.env.AGENT_LLM_API_KEY;
    app = buildServer();
    await app.ready();
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: { username: "local-admin", password: "local-demo-only" },
    });
    expect(res.statusCode).toBe(200);
    admin = { authorization: `Bearer ${res.json().access_token}` };
    const row = app.db
      .prepare("INSERT INTO service_positions(position_name,status,data_json) VALUES (?,?,?) RETURNING id")
      .get("地铁安检员", "enabled", JSON.stringify({ wage_text: "22元/小时" })) as { id: number };
    positionId = Number(row.id);
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await app?.close();
    for (const key of ["REA_DATABASE_PATH", "REA_MESSAGE_CHANNEL_PROVIDER", "REA_DIFY_PROVIDER", "AGENT_LLM_API_KEY"]) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  it("空 messages 的回复不写入 agent_session，客户那一句仍写", async () => {
    process.env.AGENT_LLM_API_KEY = "fixture-only";
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({
      model: "deepseek-chat",
      choices: [{ message: { content: JSON.stringify({ skip: true, messages: [] }) } }],
    })));
    const sessionKey = "S:empty-reply-test";
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/agent/chat",
      headers: admin,
      payload: { position_id: positionId, session_key: sessionKey, text: "好的" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().ok).toBe(true);

    const row = app.db.prepare("SELECT context_json FROM agent_session WHERE session_key=?").get(sessionKey) as
      | { context_json: string }
      | undefined;
    expect(row).toBeTruthy();
    const entries = JSON.parse(row!.context_json) as DialogueItem[];
    expect(entries.some((item) => item.role === "customer" && item.text === "好的")).toBe(true);
    // 空回复不占一轮历史。
    expect(entries.some((item) => item.role === "agent")).toBe(false);
  });
});
