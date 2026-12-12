import type { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import {
  relativeInterviewDate,
  renderTemplate,
  templateRequestsLocationCard,
  validGroupTemplate,
  validNoticeTemplate,
  validateAppointmentSettings,
} from "../src/modules/agent/appointment-dispatch.js";

// 2026-12-15 是周二，按北京时间固定住「今天」，相对日期才有确定答案。
const TUESDAY = Date.parse("2026-12-15T10:00:00+08:00");

describe("面试通知模板占位符", () => {
  it.each([
    ["2026-12-15", "今天"],
    ["2026-12-16", "明天"],
    ["2026-12-17", "后天"],
    ["2026-12-18", "本周五"],
    ["2026-12-20", "本周日"],
    ["2026-12-21", "下周一"],
    ["2026-12-22", "2026-12-22"],
  ])("把 %s 折算成「%s」", (date, label) => {
    expect(relativeInterviewDate(date, TUESDAY)).toBe(label);
  });

  it("面试日期缺失或非法时输出空串，不出现 Invalid Date", () => {
    expect(relativeInterviewDate("", TUESDAY)).toBe("");
    expect(relativeInterviewDate("2026-02-30", TUESDAY)).toBe("");
    expect(relativeInterviewDate("明天", TUESDAY)).toBe("");
  });

  it("{日期} 按面试日期渲染，缺日期时为空；{定位卡} 不占文字位", () => {
    expect(renderTemplate("日期：{日期}", { 面试日期: "2020-01-01" })).toBe("日期：2020-01-01");
    expect(renderTemplate("日期：{日期}", {})).toBe("日期：");
    expect(renderTemplate("到{定位卡}面试", {})).toBe("到面试");
    expect(templateRequestsLocationCard("到{定位卡}面试")).toBe(true);
    expect(templateRequestsLocationCard("普通通知")).toBe(false);
  });

  it("未知字段渲染时保留原文并记日志，不再静默变成空串", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      expect(renderTemplate("{姓名}{未知}", { 姓名: "张三" })).toBe("张三{未知}");
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("未知"));
    } finally {
      warn.mockRestore();
    }
  });

  it("白名单接受日期和定位卡，双花括号仍然报错", () => {
    expect(validNoticeTemplate("{姓名}你好，{日期}到{面试地址}面试{定位卡}")).toBe(true);
    expect(validGroupTemplate("{姓名} {岗位} {日期}")).toBe(true);
    expect(validNoticeTemplate("{姓名}{{日期}}")).toBe(false);
    expect(validNoticeTemplate("{姓名}{日期")).toBe(false);
    expect(validNoticeTemplate("{姓名}{随便}")).toBe(false);
    // 企微备注不开放定位卡：备注是通讯录文字，插卡没有落点。
    expect(validateAppointmentSettings({} as DatabaseSync, {
      appointment_remark_template: "{姓名}{手机号}{定位卡}",
    })).toBe("备注格式须包含{姓名}和{手机号}，可选{城市}、{面试日期}、{面试时间}，且为120字内单行文字");
  });
});
