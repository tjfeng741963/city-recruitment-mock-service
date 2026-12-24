import { monthDayOf } from "./archive-notify.js";

export function deliveryState(command: Record<string, unknown>, now: number) {
  if (command.status === "claimed" && Number(command.lease_until) <= now) return "unknown";
  return String(command.status);
}

type Booking = { phone: string; interview_date: string; interview_time: string };

// Legacy Agent and Dify notifications may have kind=message. Only exact keys
// identify the registrant. A simulated or unrelated group receipt proves nothing.
export function groupStatus(commands: Record<string, unknown>[], booking: Booking, now: number, expectedGroup: string) {
  for (const cmd of commands) {
    if (cmd.status !== "succeeded" || cmd.simulated || !cmd.receipt_at) continue;
    if (expectedGroup.startsWith("R:") && expectedGroup !== cmd.contact_id) continue;
    const prefix = String(cmd.contact_id) + ":";
    const message = String(cmd.message_id);
    if (!prefix.startsWith("R:") || !message.startsWith(prefix) || !message.slice(prefix.length).trim()) continue;
    const content = String(cmd.content);
    const slot = content.match(/\b(\d{1,2}\/\d{1,2})\s+(\d{2}:\d{2})\b/);
    if (slot && (slot[1] !== monthDayOf(booking.interview_date) || slot[2] !== booking.interview_time.padStart(5, "0"))) continue;
    if (/1[3-9]\d{9}/.test(content) && !content.includes(booking.phone)) continue;
    return "sent";
  }
  if (!commands.length) return "absent";
  const status = deliveryState(commands[0], now);
  return status === "succeeded" ? "unknown" : status;
}
