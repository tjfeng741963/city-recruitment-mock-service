/**
 * 设备运行时暂停原因的展示口径。
 *
 * 服务端心跳的 reason 有明确语义，不能都显示成"自动回复暂停"：
 * - llm_balance：模型欠费，链路是好的，充值后自动恢复，但必须让人看见；
 * - recipient_blocked：收件人核验没通过，服务端主动停发，属于"不敢发"；
 * - auto_send_failed：真的发送失败，属于"发不出去"。
 * 前两个和"发不出去"混在一起，运营只会以为设备离线。
 */
const REASON_TEXT: Record<string, string> = {
  heartbeat_timeout: "自动回复离线",
  loop_stalled: "回复进程无进展",
  wechat_login: "等待企微扫码",
  wechat_unavailable: "等待企微就绪",
  desktop_unavailable: "等待交互桌面",
  recipient_picker_open: "企微选人窗口未关闭，待回复已保留",
  identity_conflict: "企微身份冲突，请切回原绑定企业和账号",
  authorization: "设备鉴权失败",
  starting: "等待客户端初始化",
  reply_paused: "自动回复暂停",
  auto_send_failed: "自动回复失败，待核对",
  llm_balance: "模型余额不足，已暂停发送",
  recipient_blocked: "收件人核验未通过，已暂停发送",
};

/** 需要立刻处理的原因，用红色而不是黄色提示。 */
const BLOCKING = new Set(["llm_balance", "recipient_blocked", "recipient_picker_open", "identity_conflict", "authorization", "loop_stalled"]);

export function runtimeReasonText(reason: string | null | undefined): string {
  const key = (reason || "").trim();
  return REASON_TEXT[key] || "自动回复暂停";
}

export function runtimeTagType(
  runtime: { reply_ready?: boolean; reason?: string } | null | undefined,
): "success" | "warning" | "danger" {
  if (!runtime) return "warning";
  if (runtime.reply_ready) return "success";
  return BLOCKING.has((runtime.reason || "").trim()) ? "danger" : "warning";
}
