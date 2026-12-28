import { describe, expect, it } from "vitest";
import {
  allowedPoints,
  enforceInterviewTime,
  pointToMinutes,
} from "../src/modules/agent/interview-time-guard.js";

describe("pointToMinutes", () => {
  it("解析冒号格式", () => {
    expect(pointToMinutes("09:00")).toBe(540);
    expect(pointToMinutes("9:30")).toBe(570);
  });

  it("解析中文时段", () => {
    expect(pointToMinutes("上午9点")).toBe(540);
    expect(pointToMinutes("下午3点")).toBe(900);
    expect(pointToMinutes("9点半")).toBe(570);
  });

  it("解析不了就返回 null，不猜", () => {
    expect(pointToMinutes("以现场安排为准")).toBeNull();
    expect(pointToMinutes("")).toBeNull();
  });
});

describe("allowedPoints", () => {
  it("区间拆成首尾两个时间点", () => {
    expect(allowedPoints("09:00-11:00")).toEqual([540, 660]);
    expect(allowedPoints("上午9点到11点")).toEqual([540, 660]);
  });

  it("自由文本配置：带星期和「准时到」也能取出时间点", () => {
    // 真实岗位配置就是这种写法，按分隔符切会切坏
    expect(allowedPoints("周一 下午12点-12点半准时到")).toEqual([720, 750]);
  });

  it("没有具体时间就返回空集合", () => {
    expect(allowedPoints("现场安排")).toEqual([]);
    expect(allowedPoints("")).toEqual([]);
  });
});

describe("enforceInterviewTime", () => {
  const facts = { interview_time: "09:00-11:00" };

  it("文案里越界的区间整段改写，不会重复替换", () => {
    const reply = {
      messages: [{ type: "text", content: "周一下午12点-12点半准时到厂" }],
      interview: {},
    };
    const result = enforceInterviewTime(reply, facts);
    expect(result.changed).toBe(true);
    expect(reply.messages[0].content).toBe("周一9点到11点准时到厂");
  });

  it("配置范围内的时间原样保留", () => {
    const reply = { messages: [{ type: "text", content: "上午9点半到厂" }], interview: {} };
    expect(enforceInterviewTime(reply, facts).changed).toBe(false);
    expect(reply.messages[0].content).toBe("上午9点半到厂");
  });

  it("同一条回复保留工作班次，仅修正面试时间", () => {
    const reply = { messages: [{ type: "text",
      content: "早班 08:00–20:00、夜班 20:00–08:00，面试下午12点半到厂。" }], interview: {} };
    expect(enforceInterviewTime(reply, facts).changed).toBe(true);
    expect(reply.messages[0].content).toBe("早班 08:00–20:00、夜班 20:00–08:00，面试9点到11点到厂。");
  });

  it("岗位原有的上午、下午和加班区间不能被面试时间覆盖", () => {
    const hours = "长白班，上午8:15–12:00，下午13:15–17:30，加班18:00–21:00。";
    const reply = { messages: [{ type: "text", content: hours + "面试安排在18:00–21:00。" }], interview: {} };
    enforceInterviewTime(reply, { interview_time: "周一至周六 上午10点40分准时到", hours_text: hours });
    expect(reply.messages[0].content).toBe(hours + "面试安排在10点40分。");
  });

  it("档案里的时间越界时改成配置值", () => {
    const reply = { messages: [], interview: { time: "12:00", confirmed: true } };
    const result = enforceInterviewTime(reply, facts);
    expect(result.changed).toBe(true);
    expect(reply.interview.time).toBe("9点到11点");
  });

  it("事实卡没写面试时间就整体跳过，不误伤", () => {
    const reply = { messages: [{ type: "text", content: "下午12点见" }], interview: {} };
    const result = enforceInterviewTime(reply, { interview_time: "" });
    expect(result.changed).toBe(false);
    expect(reply.messages[0].content).toBe("下午12点见");
  });

  it("非文本消息不动", () => {
    const reply = {
      messages: [{ type: "image", name: "a.jpg" }],
      interview: {},
    };
    expect(enforceInterviewTime(reply as never, facts).changed).toBe(false);
  });
});
