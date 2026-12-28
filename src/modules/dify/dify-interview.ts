import { normalizeInterviewPoints, normalizePositionFacts, type InterviewPoint } from "../../shared/position-facts.js";
import { activeInterviewExtraSlots, matchesInterviewExtraSlot } from "../../shared/interview-extra-slots.js";
import { pointToMinutes } from "../agent/interview-time-guard.js";
import type { DatabaseSync } from "node:sqlite";
import { parseDeviceData } from "../../shared/device-factories.js";

const dayNames = ["日", "一", "二", "三", "四", "五", "六"];
const readText = (value: unknown) => typeof value === "string" ? value.trim() : "";
const record = (value: unknown) => value && typeof value === "object" && !Array.isArray(value)
  ? value as Record<string, unknown> : {};

function weekdays(value: unknown): number[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.map(item => {
    const name = readText(item).replace(/^(星期|周)/, "").replace(/[天七]/, "日");
    return dayNames.indexOf(name);
  }).filter(index => index >= 0))];
}

function time(value: string) {
  const match = /^(\d{1,2})[:：](\d\d)$/.exec(value);
  if (!match || Number(match[1]) > 23 || Number(match[2]) > 59) return "";
  return `${match[1].padStart(2, "0")}:${match[2]}`;
}

function windows(value: string):{start:string;end:string}[] {
  // Only expose unambiguous configured slots or a single ordinary time range.
  if (/周|星期|仅|除外|休息|另约|待定|具体|以通知|电话|后|前|工作日/.test(value)) return [];
  const sections = value.replace(/\s*准时到(?:场)?[。！!]?$/, '')
    .split(/[，,；;、]|或者|或/).map(section => section.trim()).filter(Boolean);
  if (sections.length > 1) {
    const parsed = sections.map(windows);
    return parsed.every(section => section.length === 1) ? parsed.flat() : [];
  }
  const spoken = /^(上午|下午|晚上)\s*(\d{1,2})点(半|([0-5]?\d)分)?$/.exec(sections[0] ?? '');
  if (spoken && Number(spoken[2]) >= 1 && Number(spoken[2]) <= 12) {
    const hour = Number(spoken[2]) % 12 + (spoken[1] === '上午' ? 0 : 12);
    const minute = spoken[3] === '半' ? '30' : (spoken[4] || '0').padStart(2, '0');
    const slot = `${String(hour).padStart(2, '0')}:${minute}`;
    return [{ start:slot, end:slot }];
  }
  const spokenRange = /^(.*?)\s*[-–—~～至到]\s*(.*?)$/.exec(sections[0] ?? "");
  if (spokenRange && /点/.test(sections[0])) {
    const [start, end] = spokenRange.slice(1).map(pointToMinutes);
    if (start !== null && end !== null && start < end && end < 1440) {
      const clock = (value: number) => [Math.floor(value / 60), value % 60].map(part => String(part).padStart(2, "0")).join(":");
      return [{ start: clock(start), end: clock(end) }];
    }
  }
  const matches = [...value.matchAll(/(?<!\d)\d{1,2}[:：]\d\d(?!\d)/g)].map(m => m[0]);
  if (matches.length === 1 && /^(?:(?:每天|每日)\s*)?(?:上午|下午|晚上)?\s*\d{1,2}[:：]\d\d\s*$/.test(value)) {
    const slot = time(matches[0]);
    if (!slot || (/下午|晚上/.test(value) && slot < "12:00")) return [];
    return [{ start: slot, end: slot }];
  }
  if (matches.length !== 2 || !/^(?:(?:每天|每日)\s*)?(?:上午|下午|晚上)?\s*\d{1,2}[:：]\d\d\s*(?:-|–|—|~|～|至|到)\s*\d{1,2}[:：]\d\d\s*$/.test(value)) return [];
  const [start, end] = matches.map(time);
  if (!start || !end || start >= end || (/下午|晚上/.test(value) && start < "12:00")) return [];
  return [{ start, end }];
}

function parseSchedule(rawTime: string, explicitDays: number[], overrideDays = false) {
  const rule = /^(?:[^：:]{1,30}[：:]\s*)?(?:周|星期)([一二三四五六日天])\s*(?:至|到|[-–—])\s*(?:周|星期)?([一二三四五六日天])(?:\s*[（(](?:可安排住宿)[）)])?\s*(.+)$/.exec(rawTime);
  const byText = /^(?:每天|每日)/.test(rawTime) ? [1,2,3,4,5,6,0] : [];
  if (rule) {
    const [[first], [last]] = rule.slice(1, 3).map(day => weekdays([day]));
    if (first!==undefined&&last!==undefined) {
      for(let offset=0;offset<7;offset++){
        const day=(first+offset)%7;
        byText.push(day);
        if(day===last)break;
      }
    }
  }
  const singleDay = !rule ? /^(?:周|星期)([一二三四五六日天])\s+(.+)$/.exec(rawTime) : null;
  if (singleDay) byText.push(...weekdays([singleDay[1]]));
  const days = overrideDays && byText.length ? byText
    : explicitDays.length && byText.length ? explicitDays.filter(day => byText.includes(day))
    : explicitDays.length ? explicitDays : byText;
  return {
    days,
    dayLabels: days.map(day => `周${dayNames[day]}`),
    slots: windows(rule?.[3] ?? singleDay?.[2] ?? rawTime),
    timeText: rawTime,
  };
}

export function interviewSchedule(db: DatabaseSync, positionId: number, facts: { interview_time?: unknown; interview_address?: unknown }, resolvedAddress = false) {
  const row = db.prepare(`SELECT p.data_json, c.data_json city_json, c.id city_id
    FROM service_positions p LEFT JOIN factories f ON f.id=p.factory_id
    LEFT JOIN cities c ON c.id=COALESCE(p.city_id,f.city_id) WHERE p.id=?`).get(positionId) as
    { data_json: string; city_json: string | null; city_id: number | null } | undefined;
  const position = parseDeviceData(row?.data_json);
  const city = parseDeviceData(row?.city_json);
  const cityDays = weekdays(record(city.interview).days);
  const positionDays = weekdays(position.interview_days);
  const interviewTime = readText(facts.interview_time);
  const useSavedTimeDays = !positionDays.length && Boolean(interviewTime && interviewTime === readText(position.interview_time));
  const defaults = parseSchedule(interviewTime, positionDays.length ? positionDays : cityDays, useSavedTimeDays);
  const points = normalizeInterviewPoints(position.interview_points);
  const cityInterview = record(city.interview);
  const address = readText(facts.interview_address) || (resolvedAddress ? ''
    : readText(cityInterview.location) || readText(cityInterview.raw_address) || readText(normalizePositionFacts(position).interview_address));
  const uniquePoints = points.filter((point, index) => points.findIndex(p => p.name === point.name) === index);
  if (uniquePoints.length === 1 && !uniquePoints[0].address) uniquePoints[0].address = address;
  if (!uniquePoints.length && address) uniquePoints.push({ name: address, address });
  return {
    ...defaults,
    points: uniquePoints,
    extraSlots: activeInterviewExtraSlots(position),
    cityId: row?.city_id ?? null,
  };
}

type InterviewSchedule = ReturnType<typeof interviewSchedule>;

export function scheduleForPoint(schedule: InterviewSchedule, point: InterviewPoint) {
  return point.interview_time ? parseSchedule(point.interview_time, schedule.days, true) : schedule;
}

export function bookableInterviewPoints(schedule: InterviewSchedule) {
  return schedule.points.filter(point => {
    const times = scheduleForPoint(schedule, point);
    return point.address && ((times.days.length && times.slots.length) || schedule.extraSlots.some(slot => slot.point === point.name));
  });
}

export function describeInterviewPoint(point: InterviewPoint) {
  const place = point.address && point.address !== point.name ? `${point.name}（${point.address}）` : point.name;
  return point.interview_time ? `${place} · ${point.interview_time}` : place;
}

export function interviewDate(value: string, now = new Date()) {
  const today = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai" }).format(now);
  const start = Date.parse(`${today}T00:00:00Z`);
  let date = value.normalize("NFKC").trim();
  const relative = ["今天", "明天", "后天"].indexOf(date);
  if (relative >= 0) date = new Date(start + relative * 86400000).toISOString().slice(0, 10);
  const chinese = /^(?:(\d{4})年)?(\d{1,2})月(\d{1,2})[日号]$/.exec(date);
  const short = /^(\d{1,2})\/(\d{1,2})$/.exec(date);
  if (chinese || short) {
    const [,year,month,day] = chinese ?? [short![0], "", short![1], short![2]];
    const january = today.slice(5, 7) === "12" && Number(month) === 1;
    date = (year || String(Number(today.slice(0, 4)) + Number(january))) + "-" + month.padStart(2, "0") + "-" + day.padStart(2, "0");
  }
  if (!/^\d{4}-\d\d-\d\d$/.test(date)) return "";
  const stamp = Date.parse(`${date}T00:00:00Z`);
  return Number.isFinite(stamp) && new Date(stamp).toISOString().slice(0,10) === date
    && stamp >= start && stamp <= start+30*86400000 ? date : "";
}

export function validateInterview(db: DatabaseSync, positionId: number, schedule: ReturnType<typeof interviewSchedule>,
  date: string, slot: string, pointName: string, now = new Date()) {
  const point = schedule.points.find(item => item.name === pointName);
  if (!point?.address) return { error: "这个面试点暂未开放预约。" };
  const times = scheduleForPoint(schedule, point);
  const validDate = interviewDate(date, now);
  const validTime = time(slot);
  if (!validDate || !validTime || Date.parse(`${validDate}T${validTime}:00+08:00`) <= now.getTime()) return { error: "请选择未来的面试日期和时间。" };
  if (schedule.extraSlots.some(slot => slot.point === point.name && matchesInterviewExtraSlot(slot, validDate, validTime, now.getTime()))) {
    return { date: validDate, time: validTime, point } as const;
  }
  if (!times.days.length || !times.slots.length) return { error: "这个日期和时段没有可预约的面试场次。" };
  const weekday = new Date(`${validDate}T00:00:00Z`).getUTCDay();
  if (!times.days.includes(weekday)) return { error: "该日期不在已配置的面试星期内，请另选一天。" };
  if (!times.slots.some(window => validTime >= window.start && validTime <= window.end)) return { error: "该时间不在可面试时段内，请另选时间。" };
  const closed = db.prepare(`SELECT 1 FROM service_position_holidays WHERE position_id=? AND holiday_date=? AND is_active=1
    UNION ALL SELECT 1 FROM holiday_schedules WHERE city_id=? AND date=? AND kind='holiday' LIMIT 1`)
    .get(positionId, validDate, schedule.cityId, validDate);
  if (closed) return { error: "该日期已设置为休息日，请另选一天。" };
  return { date:validDate, time:validTime, point } as const;
}
