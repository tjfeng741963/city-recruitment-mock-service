import { describe, expect, it } from "vitest";
import { runtimeReasonText, runtimeTagType } from "../frontend-vue/src/components/agent/runtime-status.js";

describe("设备暂停原因的展示", () => {
  it("模型欠费与收件人核验单独成句，不再混成一句“自动回复暂停”", () => {
    expect(runtimeReasonText("llm_balance")).toContain("余额");
    expect(runtimeReasonText("recipient_blocked")).toContain("收件人核验");
    expect(runtimeReasonText("auto_send_failed")).toContain("失败");
    expect(runtimeReasonText("llm_balance")).not.toBe(runtimeReasonText("auto_send_failed"));
  });

  it("需要立刻处理的原因用红色，普通等待用黄色，就绪用绿色", () => {
    expect(runtimeTagType({ reply_ready: true, reason: "ready" })).toBe("success");
    expect(runtimeTagType({ reply_ready: false, reason: "llm_balance" })).toBe("danger");
    expect(runtimeTagType({ reply_ready: false, reason: "recipient_blocked" })).toBe("danger");
    expect(runtimeReasonText("recipient_picker_open")).toContain("选人窗口");
    expect(runtimeTagType({ reply_ready: false, reason: "recipient_picker_open" })).toBe("danger");
    expect(runtimeTagType({ reply_ready: false, reason: "wechat_login" })).toBe("warning");
    expect(runtimeTagType({ reply_ready: false, reason: "auto_send_failed" })).toBe("warning");
  });

  it("未知原因与空值有兜底文案，不显示空白", () => {
    expect(runtimeReasonText("something_new")).toBe("自动回复暂停");
    expect(runtimeReasonText("")).toBe("自动回复暂停");
    expect(runtimeReasonText(undefined)).toBe("自动回复暂停");
    expect(runtimeTagType(null)).toBe("warning");
  });
});
