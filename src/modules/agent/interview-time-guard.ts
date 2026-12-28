/** 面试时间护栏：模型回传的 interview.time 必须与事实卡 interview_time 一致。
 *
 * 背景（2026-11-29 实测）：客户问「面试地点呢」，事实卡配置 09:00-11:00，
 * 模型却回「周一下午12点-12点半」。模型把知识库里「下午我单独给你安排」
 * 扩写成了具体时间点，而当时 slots 里还没有 interview_at，
 * align_reply_with_slots 没有基准可比，护栏等于空转。
 *
 * 这里改成不依赖 slots：只要事实卡写了面试时间，就以它为准——
 * 档案里的 time 改成配置值，文案里越界的时间点也一并改写。
 * 配置解析不出时间点（比如只写了「以现场安排为准」）就整体跳过，不猜。
 */

export type InterviewDraft = {
  date?: string;
  time?: string;
  confirmed?: boolean;
};

const CN_DIGITS: Record<string, number> = {
  零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10,
};

function cnNumber(text: string): number | null {
  if (/^\d+$/.test(text)) return Number(text);
  if (text === "十") return 10;
  if (text.length === 2 && text[0] === "十") return 10 + (CN_DIGITS[text[1]] ?? 0);
  if (text.length === 2 && text[1] === "十") return (CN_DIGITS[text[0]] ?? 0) * 10;
  if (text.length === 1 && text in CN_DIGITS) return CN_DIGITS[text];
  return null;
}

/** 单个时间点 → 当天分钟数。「下午3点」=900、「9:30」=570、解析不了返回 null。 */
export function pointToMinutes(raw: string): number | null {
  const text = raw.trim();
  const colon = /^(\d{1,2})[:：](\d{2})$/.exec(text);
  if (colon) {
    const h = Number(colon[1]);
    const m = Number(colon[2]);
    return h <= 23 && m <= 59 ? h * 60 + m : null;
  }
  const dot = /^(上午|早上|中午|下午|晚上)?\s*([0-9一二三四五六七八九十两]{1,3})\s*点(半|[0-9一二三四五六七八九十]{1,2}分)?$/.exec(text);
  if (!dot) return null;
  const hour = cnNumber(dot[2]);
  if (hour === null || hour > 23) return null;
  let minutes = hour * 60;
  const period = dot[1] || "";
  if (period === "下午" || period === "晚上") {
    // 下午 1-11 点换算成 13-23；下午 12 点仍是 12 点。
    if (hour < 12) minutes += 12 * 60;
  } else if (period === "中午") {
    if (hour < 11) minutes += 12 * 60;
  }
  if (dot[3] === "半") minutes += 30;
  else if (dot[3]) {
    const tail = cnNumber(dot[3].replace("分", ""));
    if (tail !== null) minutes += tail;
  }
  return minutes;
}

/** 事实卡里的面试时间 → 允许的时间点集合。
 *
 * 配置是自由文本（「周一 下午12点-12点半准时到」），不能按 `-`/`到` 切分——
 * 「准时到」里的「到」会被当成分隔符，把「周一 下午12点」切坏。
 * 直接用时间点正则扫全文，拿到几个算几个。
 */
export function allowedPoints(configured: string): number[] {
  const text = String(configured || "").trim();
  if (!text) return [];
  const points: number[] = [];
  // 逐个时间点扫，不按分隔符切分：配置是自由文本（「周一 下午12点-12点半准时到」），
  // 按「到」切会把「准时到」切坏、按「-」切会把「周一 下午12点」带上前缀解析失败。
  const pattern = /(?:上午|早上|中午|下午|晚上)?\s*\d{1,2}\s*(?:[:：]\s*\d{2}|点(?:半|\d{1,2}分)?)/g;
  for (const match of text.matchAll(pattern)) {
    const minutes = pointToMinutes(match[0].replace(/\s+/g, ""));
    if (minutes !== null) points.push(minutes);
  }
  return points;
}

/** 文案里出现的具体时间点（分钟）。只认「X点/X:XX」这类明确说法。 */
export function textPoints(content: string): Array<{ raw: string; minutes: number }> {
  const out: Array<{ raw: string; minutes: number }> = [];
  const pattern = /(?:上午|早上|中午|下午|晚上)?\s*\d{1,2}\s*(?:[:：]\s*\d{2}|点(?:半|\d{1,2}分)?)/g;
  for (const match of content.matchAll(pattern)) {
    const minutes = pointToMinutes(match[0].replace(/\s+/g, ""));
    if (minutes !== null) out.push({ raw: match[0], minutes });
  }
  return out;
}

function label(points: number[]): string {
  const one = (minutes: number) => {
    const h = Math.floor(minutes / 60);
    const m = minutes % 60;
    return m ? `${h}点${m}分` : `${h}点`;
  };
  if (points.length >= 2) return `${one(points[0])}到${one(points[points.length - 1])}`;
  return one(points[0]);
}

/** 文案里的时间片段：`下午12点-12点半` 这种区间整体匹配，避免替换两次。 */
const TIME_SPAN =
  /(?:上午|早上|中午|下午|晚上)?\s*\d{1,2}\s*(?:[:：]\s*\d{2}|点(?:半|\d{1,2}分)?)(?:\s*[-–~至到]\s*(?:上午|早上|中午|下午|晚上)?\s*\d{1,2}\s*(?:[:：]\s*\d{2}|点(?:半|\d{1,2}分)?))?/g;
const SHIFT_PREFIX = /(?:早班|晚班|夜班|长白班|白班|中班|上班时间|下班时间|工作时间)\s*(?:是|为|从|在|[:：])?\s*$/;

/** 允许误差：半小时以内算同一时段（「9点」和「9:30」不打架）。 */
const TOLERANCE_MINUTES = 30;

export function enforceInterviewTime(
  reply: { messages: Array<{ type?: string; content?: string }>; interview: InterviewDraft },
  facts: Record<string, string>,
): { changed: boolean; reason: string } {
  const configured = String(facts.interview_time || "").trim();
  const allowed = allowedPoints(configured);
  if (!allowed.length) return { changed: false, reason: "" };

  let changed = false;

  const weekday = /^(?:每)?(?:周|星期)([一二三四五六日天])\s*(?=上午|下午|中午|晚上|早上|\d)/u.exec(configured)?.[1];
  if (weekday) {
    const day = "日一二三四五六".indexOf(weekday.replace("天", "日"));
    const today = new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Shanghai" });
    const currentDay = new Date(`${today}T00:00:00Z`).getUTCDay();
    if (reply.interview?.date && /^\d{4}-\d{2}-\d{2}$/u.test(reply.interview.date)
        && new Date(`${reply.interview.date}T00:00:00Z`).getUTCDay() !== day) {
      reply.interview.date = "";
      reply.interview.time = "";
      reply.interview.confirmed = false;
      changed = true;
    }
    for (const message of reply.messages) {
      if (message.type !== "text" || !message.content) continue;
      message.content = message.content.split(/(?<=[。？！!?\n])/u).map(sentence => {
        const relative = /(今天|明天|后天)/u.exec(sentence)?.[1];
        if (!relative || !/面试|看车间|到厂/u.test(sentence) || !textPoints(sentence).length
            || !/(?:能|可以|方便|请|记得|安排|准时|过来|到厂|来面试)/u.test(sentence)
            || /没有安排|不安排|不面试|不能|不方便|未安排|不开放|没(?:有)?面试|不用|别来|不来|改到|改为|只有|每周|下周/u.test(sentence)) return sentence;
        const offset = ["今天", "明天", "后天"].indexOf(relative);
        if ((currentDay + offset) % 7 === day) return sentence;
        changed = true;
        return sentence.slice(0, sentence.indexOf(relative)) + `面试安排在每周${weekday}${label(allowed)}，你这个时间方便吗？`;
      }).join("");
    }
  }

  // 1) 档案：模型填的时间不在配置范围内就改回配置
  const declared = reply.interview?.time ? pointToMinutes(String(reply.interview.time)) : null;
  if (declared !== null && !allowed.some((point) => Math.abs(point - declared) <= TOLERANCE_MINUTES)) {
    reply.interview.time = label(allowed);
    changed = true;
  }

  // 2) 文案：越界的时间片段统一改写成配置时段（整段匹配，只替换一次）
  const replacement = label(allowed);
  // 一个工作日可能分上午、下午和加班三段，只有首段前有“长白班”。
  // 仅保留岗位原文中的完整时段。面试、到厂等指引照常校验。
  const shiftSpans = new Set(Array.from((facts.hours_text || "").matchAll(TIME_SPAN), match => match[0].trim()));
  for (const message of reply.messages) {
    if (message.type !== "text" || !message.content) continue;
    let hit = false;
    const next = message.content.replace(TIME_SPAN, (raw, offset: number, content: string) => {
      if (SHIFT_PREFIX.test(content.slice(Math.max(0, offset - 18), offset))) return raw;
      if (shiftSpans.has(raw.trim()) && /[-–~至到]/u.test(raw)) {
        const sentence = content.slice(0, offset).split(/[。！？!?\n]/u).at(-1) || "";
        const following = content.slice(offset + raw.length).split(/[。！？!?\n]/u)[0];
        if (!/面试|到厂|集合|报到|预约|看车间/u.test(sentence + following)) return raw;
      }
      const minutes = pointToMinutes(raw.replace(/\s+/g, ""));
      if (minutes !== null) {
        if (allowed.some((point) => Math.abs(point - minutes) <= TOLERANCE_MINUTES)) return raw;
        hit = true;
        return replacement;
      }
      // 区间（「12点-12点半」）：首尾任一端越界就整段替换
      const ends = raw.split(/[-–~至到]/).map((part) => part.trim());
      const parsedEnds = ends.map((part) => pointToMinutes(part)).filter((value): value is number => value !== null);
      if (!parsedEnds.length) return raw;
      if (parsedEnds.every((point) => allowed.some((a) => Math.abs(a - point) <= TOLERANCE_MINUTES))) return raw;
      hit = true;
      return replacement;
    });
    if (hit) {
      message.content = next;
      changed = true;
    }
  }

  return {
    changed,
    reason: changed ? `面试时间与事实卡不一致（${configured}），已按配置改写` : "",
  };
}
