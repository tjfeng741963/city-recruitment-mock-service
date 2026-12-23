import { normalizeInterviewPoints } from "./position-facts.js";

export interface InterviewExtraSlot {
  date: string;
  start: string;
  end: string;
  point: string;
}

const time = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

export function extraSlotTimestamp(date: string, timeLabel: string) {
  return Date.parse(date + "T" + timeLabel + ":00+08:00");
}

function readSlot(value: unknown): InterviewExtraSlot | undefined {
  if (!value || typeof value !== "object") return;
  const { date, start, end, point } = value as InterviewExtraSlot;
  if ([date, start, end, point].some(field => typeof field !== "string") || !point.trim()
      || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !time.test(start) || !time.test(end) || start >= end) return;
  const day = new Date(date + "T00:00:00Z");
  if (!Number.isFinite(day.getTime()) || day.toISOString().slice(0, 10) !== date) return;
  return { date, start, end, point: point.trim() };
}

export function validateInterviewExtraSlots(position: Record<string, unknown>): string | undefined {
  const value = position.interview_extra_slots;
  if (value === undefined) return;
  if (!Array.isArray(value)) return "临时面试场次必须是列表";
  const points = normalizeInterviewPoints(position.interview_points);
  const slots: InterviewExtraSlot[] = [];
  for (const item of value) {
    const slot = readSlot(item);
    if (!slot) return "请填写有效的场次日期、面试点和起止时间，结束时间须晚于开始时间";
    const matchingPoints = points.filter(point => point.name === slot.point);
    if (matchingPoints.length !== 1 || !matchingPoints[0].address) return "请选择已填写地址的面试点";
    if (slots.some(other => other.date === slot.date && other.point === slot.point
      && other.start <= slot.end && slot.start <= other.end)) return "同一日期和面试点的临时场次不能重叠";
    slots.push(slot);
  }
  position.interview_extra_slots = slots;
}

export function activeInterviewExtraSlots(position: Record<string, unknown>, now = Date.now()): InterviewExtraSlot[] {
  const value = position.interview_extra_slots;
  if (!Array.isArray(value)) return [];
  const points = normalizeInterviewPoints(position.interview_points);
  return value.flatMap(item => {
    const slot = readSlot(item);
    return slot && extraSlotTimestamp(slot.date, slot.end) > now
      && points.filter(point => point.name === slot.point && point.address).length === 1 ? [slot] : [];
  }).sort((a, b) => a.date.localeCompare(b.date) || a.start.localeCompare(b.start));
}

export function extraInterviewLabel(slots: InterviewExtraSlot[]): string {
  return slots.map(slot => slot.date + " " + slot.start + "–" + slot.end + "（" + slot.point + "，仅当天）").join("、");
}

export function matchesInterviewExtraSlot(slot: InterviewExtraSlot, date: string, timeLabel: string, now = Date.now()): boolean {
  return slot.date === date && timeLabel >= slot.start && timeLabel <= slot.end && extraSlotTimestamp(date, timeLabel) > now;
}
