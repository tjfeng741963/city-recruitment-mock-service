import { describe, expect, it } from "vitest";
import { parseAgentFollowup } from "../src/modules/agent/agent-llm.js";
import {
  buildOrchestration,
  guessCustomerName,
  mergeArchive,
  parseScripts,
  type ArchiveRecord,
} from "../src/modules/agent/agent-orchestrator.js";

// 编排层：话术库解析、prompt 拼装、档案合并。纯函数，不碰网络。
// 代码级护栏（guardScript/guardMoney）已于 2026-11-17 按运营决定拆除：
// 话术约束走 prompt，相信模型。
describe("agent orchestrator", () => {
  const PERSONA = `你是深圳地铁安检的招工人员。

# 回复规则
1. 命中话术库就用原文。

# 话术库（命中就发原文，数字不许改）

[S1 外宿人员嫌弃面试地址远]
面试地址是可以直达的，面试好分岗分线路分发制服。
总基地你只需要过来一次即可。

[S2 工资待遇不清晰/嫌低]
早班7-15 夜班15-22.40
咱们是转正175/班5-6小时 350/天9-10小时
额外还有高峰补贴30-43.7/次 上班就有

[S3 连班时间长]
月休4-6天，两个班实际在岗时间也才10到12个小时。`;

  it.each([undefined, null, [], {}, { needed: "true" },
    { needed: true, stage: "work_location_answered", reason: "已回答" },
    { needed: true, stage: "work_location", reason: " " },
    { needed: true, stage: "work_location", reason: "字".repeat(121) },
  ].map(value => ({ value })))("ignores invalid follow-up metadata %#", ({ value }) => {
    expect(parseAgentFollowup(value)).toBeUndefined();
  });

  it("accepts explicit decisions using the existing rule stages", () => {
    expect(parseAgentFollowup({ needed: false })).toEqual({ needed: false });
    for (const stage of ["work_location", "interview_invite"] as const) {
      expect(parseAgentFollowup({ needed: true, stage, reason: " 已回答 " }))
        .toEqual({ needed: true, stage, reason: "已回答" });
    }
  });

  it("parseScripts 把人设里的 [Sx] 段落解析成话术库", () => {
    const scripts = parseScripts(PERSONA);
    expect(scripts.map((script) => script.id)).toEqual(["S1", "S2", "S3"]);
    expect(scripts[0].title).toBe("外宿人员嫌弃面试地址远");
    expect(scripts[1].content).toContain("175/班");
    // 人设正文里的话术段落不留在开头：它已经进了话术库，避免喂两遍
    const { messages } = buildOrchestration({ persona: PERSONA, facts: {}, history: [], input: "你好" });
    expect(messages[0].content.startsWith("你是深圳地铁安检的招工人员。")).toBe(true);
    // 话术段落只出现在「话术库」区，人设开头的正文里不能再带一份
    const headBeforeScript = messages[0].content.split("# 话术库")[0];
    expect(headBeforeScript).not.toContain("[S1");
    expect(headBeforeScript).not.toContain("175/班");
  });

  it("buildOrchestration 按无状态多轮拼接：system + 历史 + 当前句", () => {
    const { messages, scripts } = buildOrchestration({
      persona: PERSONA,
      facts: { wage_text: "160/班" },
      history: [
        { role: "customer", text: "多少钱" },
        { role: "agent", text: "160 一班" },
      ],
      input: "有夜班吗",
    });
    expect(messages).toHaveLength(4);
    expect(messages[0].role).toBe("system");
    expect(messages[0].content).toContain("160/班");
    expect(messages[0].content).toContain("[S1 外宿人员嫌弃面试地址远]");
    expect(messages[1]).toEqual({ role: "user", content: "多少钱" });
    // assistant 历史装回 JSON 信封：与输出格式一致，模型不会从第 2 轮
    // 开始模仿纯文本、丢掉 JSON 输出（2026-11-17 真调复现过）。
    expect(messages[2].role).toBe("assistant");
    const assistantEnvelope = JSON.parse(messages[2].content) as { messages?: Array<{ type?: string; content?: string }> };
    expect(assistantEnvelope.messages?.[0]).toEqual({ type: "text", content: "160 一班" });
    expect(messages[3]).toEqual({ role: "user", content: "有夜班吗" });
    expect(scripts).toHaveLength(3);
  });

  it("prompt 不再要求 script_used 声明：护栏拆除后由模型自由引用原文", () => {
    const { messages } = buildOrchestration({ persona: PERSONA, facts: {}, history: [], input: "工资多少" });
    // 输出规范里不应再出现 script_used
    expect(messages[0].content).not.toContain("script_used");
    // 话术使用规则仍在：命中就引用原文，数字不改
    expect(messages[0].content).toContain("用该类原文回答");
  });

  it("sentSummary 只注入真实已发送内容，并要求模型避免整段复述", () => {
    const { messages } = buildOrchestration({
      persona: PERSONA,
      facts: { wage_text: "160/班" },
      history: [],
      sentSummary: ["招聘要求：18-45 岁", "薪资：160/班"],
      opening: [{kind:"text",content:"这段从未真正发送过"}],
      input: "工资多少",
    });
    expect(messages.some((message) => message.content.includes("已经发送过的流程内容"))).toBe(true);
    expect(messages.find((message) => message.content.includes("已经发送过的流程内容"))?.content).toContain("不要把整段再次复述");
    expect(messages.some(message => message.content.includes("这段从未真正发送过"))).toBe(false);
  });

  it("system 注入今天日期与 interview 规范：面试档案由模型判断，无硬提取", () => {
    const { messages } = buildOrchestration({
      persona: PERSONA,
      facts: {},
      now: "2026年11月17日 星期二",
      history: [],
      input: "明天能面试吗",
    });
    const system = messages[0].content;
    expect(system).toContain("2026年11月17日");
    // interview 字段进入输出规范，且明确「换算具体日期、默认上午10点、改时间覆盖」
    expect(system).toContain('"interview":{"date":"","time":"","confirmed":false}');
    expect(system).toContain("YYYY-MM-DD");
    expect(system).toContain("默认上午 10:00");
    expect(system).toContain("X月X日上午10点");
  });

  it("mergeArchive：非空才覆盖，改时间覆盖旧约定，没提就保留", () => {
    const existing: ArchiveRecord = {
      name: "王五",
      phone: "13711112222",
      city: "深圳",
      interview_date: "2026-11-18",
      interview_time: "10:00",
      interview_confirmed: true,
    };
    // 客户改时间：新 date/time 覆盖，姓名电话保留
    const changed = mergeArchive(existing, {}, { date: "2026-11-19", time: "14:00", confirmed: true });
    expect(changed).toEqual({
      name: "王五",
      phone: "13711112222",
      city: "深圳",
      interview_date: "2026-11-19",
      interview_time: "14:00",
      interview_confirmed: true,
    });
    // 只聊天没提面试：旧约定原样保留
    const untouched = mergeArchive(existing, {}, {});
    expect(untouched.interview_date).toBe("2026-11-18");
    // 新档案：capture 与 interview 直接写入
    const fresh = mergeArchive(
      null,
      { name: "李四", phone: "13912345678", city: "东莞" },
      { date: "2026-11-20", time: "10:00", confirmed: true },
    );
    expect(fresh.name).toBe("李四");
    expect(fresh.interview_date).toBe("2026-11-20");
    expect(fresh.interview_confirmed).toBe(true);
  });
});

// 姓名兜底抽取（2026-11-20）：模型漏填 capture.name 时，从客户原话补一次。
// 线上 3 条登记姓名全空，导致「推群」条件永远不成立，群聊一条都没收到。
describe("guessCustomerName", () => {
  it("抽取「我叫X」", () => {
    expect(guessCustomerName("我叫张三")).toBe("张三");
    expect(guessCustomerName("你好，我叫李小明，想问问安检员")).toBe("李小明");
  });

  it("抽取「我是X」", () => {
    expect(guessCustomerName("我是王五，想了解一下")).toBe("王五");
  });

  it("抽取「叫我X」和「姓名：X」", () => {
    expect(guessCustomerName("叫我小赵就行")).toBe("小赵");
    expect(guessCustomerName("姓名：陈六")).toBe("陈六");
    expect(guessCustomerName("姓名: 周七")).toBe("周七");
  });

  it("地名/状态词不当姓名", () => {
    // 「我是深圳的」如果被抽成「深圳的」，推群就会写错名字
    expect(guessCustomerName("我是深圳的")).toBe("");
    expect(guessCustomerName("我是来找工作的")).toBe("");
    expect(guessCustomerName("我是老师")).toBe("");
  });

  it("无关文本返回空", () => {
    expect(guessCustomerName("")).toBe("");
    expect(guessCustomerName("你好")).toBe("");
    expect(guessCustomerName("多少钱一个月")).toBe("");
  });
});

describe("fact order rule", () => {
  it("scopes conversational consent to opted-in accounts without inventing a time",()=>{
    const options={persona:"招聘顾问",facts:{},history:[],input:"好的"};
    const legacy=buildOrchestration(options).messages[0].content;
    const enabled=buildOrchestration({...options,appointmentConsent:{date:"2026-12-01",time:"14:00",pending:true,confirmed:false}}).messages[0].content;
    expect(legacy).toContain("默认上午 10:00");
    expect(legacy).not.toContain("预约口语确认");
    expect(enabled).not.toContain("默认上午 10:00");
    expect(enabled).toContain("不要求固定确认口令");
    expect(enabled).toContain('"pending":true');
  });
  it("tells the model to keep the fact-card order in a single reply", () => {
    const { messages } = buildOrchestration({
      persona: "招聘顾问",
      facts: { job_title: "地铁安检员", wage_text: "150/班", hours_text: "早班6:00-15:00" },
      history: [],
      input: "什么岗位，几点上班",
    });
    const system = messages[0].content;
    // 2026-11-25：客户看到「时间…岗位…」会以为是另一个岗位，必须按事实卡顺序说
    expect(system).toContain("顺序必须与「岗位事实」里的顺序一致");
    // 事实卡本身也必须是稳定顺序：岗位在工价前、工价在班次前
    expect(system.indexOf("岗位（job_title）")).toBeLessThan(system.indexOf("工价（wage_text）"));
    expect(system.indexOf("工价（wage_text）")).toBeLessThan(system.indexOf("班次（hours_text）"));
  });
});
