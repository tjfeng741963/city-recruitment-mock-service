import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { interviewSchedule, bookableInterviewPoints, validateInterview } from "../src/modules/dify/dify-interview.js";
import { activeInterviewExtraSlots, validateInterviewExtraSlots } from "../src/shared/interview-extra-slots.js";

const point = { name: "正大门", address: "正门集合处" };
const extra = { date: "2027-01-03", start: "12:00", end: "12:30", point: point.name };
const regular = "周一 下午12点-12点半准时到";
const position = { interview_days: ["周一"], interview_time: regular, interview_points: [point], interview_extra_slots: [extra] };

describe("one-time interview sessions", () => {
  it("validates calendar dates, addresses and overlapping windows", () => {
    expect(validateInterviewExtraSlots(structuredClone(position))).toBeUndefined();
    for (const item of [
      { ...extra, date: "2027-02-29" }, { ...extra, start: "25:00" },
      { ...extra, end: "11:30" }, { ...extra, point: "别的门" },
    ]) expect(validateInterviewExtraSlots({ ...position, interview_extra_slots: [item] })).toBeTruthy();
    expect(validateInterviewExtraSlots({ ...position, interview_extra_slots: [extra, extra] })).toBeTruthy();
    expect(activeInterviewExtraSlots(position, Date.parse("2027-01-03T12:29:59+08:00"))).toEqual([extra]);
    expect(activeInterviewExtraSlots(position, Date.parse("2027-01-03T12:30:00+08:00"))).toEqual([]);
  });

  it("opens the selected date and point, keeps Monday bookable and expires automatically", () => {
    const clock = new Date("2026-12-23T16:00:00+08:00");
    vi.setSystemTime(clock);
    const db = new DatabaseSync(":memory:");
    try {
      db.exec("CREATE TABLE service_positions(id, factory_id, city_id, data_json); CREATE TABLE factories(id, city_id); CREATE TABLE cities(id, data_json); CREATE TABLE service_position_holidays(position_id, holiday_date, is_active); CREATE TABLE holiday_schedules(city_id, date, kind)");
      const other = { name: "另一个门", address: "其他地址" };
      db.prepare("INSERT INTO service_positions VALUES (1,1,1,?)").run(JSON.stringify({ ...position, interview_points: [point, other] }));
      db.prepare("INSERT INTO service_position_holidays VALUES (1,?,1)").run(extra.date);
      const schedule = () => interviewSchedule(db, 1, { interview_time: regular });
      const book = (date: string, time: string, name = point.name) => validateInterview(db, 1, schedule(), date, time, name, new Date());
      expect(bookableInterviewPoints(schedule())).toContainEqual(point);
      expect(book("2027-01-03", "12:00")).toMatchObject({ date: extra.date, point });
      expect(book("2027-01-03", "12:31")).toHaveProperty("error");
      expect(book("2027-01-03", "12:00", other.name)).toHaveProperty("error");
      expect(book("2027-01-10", "12:00")).toHaveProperty("error");
      expect(book("2027-01-04", "12:15")).toMatchObject({ date: "2027-01-04", point });
      db.exec("UPDATE service_positions SET data_json=json_set(data_json,'$.interview_extra_slots',json('[]'))");
      expect(book("2027-01-03", "12:00")).toHaveProperty("error");
      expect(book("2027-01-04", "12:15")).toMatchObject({ point });
    } finally {
      db.close();
      vi.useRealTimers();
    }
  });
});
