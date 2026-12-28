/** Source-independent rules. Never turn an advance or a bonus into a wage. */
const amount = String.raw`\d+(?:\.\d+)?(?:\s*[-–—~～至到]\s*\d+(?:\.\d+)?)?\s*(?:元|块)`;
const welfare = new RegExp(
  `(?:每周|每月|入职|满月|每人)?(?:可)?(?:预支|预借|借支|入职红包|红包|补贴|奖励|奖金)[:：为可达\\s]*${amount}|` +
  `${amount}(?:的)?(?:入职红包|红包|入职奖励|补贴|奖金|预支)`, "gu",
);
const wage = new RegExp(`(?:高达|满月|转正后|入职后|最高|每小时|时薪|工价|薪资|工资|月薪)[为是达:：\\s]*${amount}(?:[／/每](?:小时|时|月|天))?`, "gu");
const clock = String.raw`(?:(?:早上|上午|中午|下午|晚上)\s*)?(?:[01]?\d|2[0-3])(?:[:：][0-5]\d|点(?:半|[0-5]?\d分?)?)`;
const slot = new RegExp(`${clock}(?:\\s*(?:至|到|[-~～—–])${clock})?`, "gu");

export function generalize(text: string) {
  return text.split(/([，,。；;！？\n])/u).map(clause => {
    const value = clause.replace(welfare, "{福利}").replace(wage, "{工资}")
      .replace(/(?:每周|每月)?(?:可)?(?:预支|借支|预借)\{工资\}|\{工资\}(?:入职红包|补贴|奖金)/gu,"{福利}")
      .replace(/(?:高达|满月|最高|转正后)\{工资\}/gu,"{工资}")
      .replace(/(?:\{福利\}[、，,\s]*)+\{福利\}/gu,"{福利}")
      .replace(/((?:面试(?:地点|地址)|报到地点|集合地点)[为是:：\s]*)[^{}\n]{1,80}?(?:路|街|巷|大道)\s*\d+号/gu,"$1{面试地址}")
      .replace(/((?:工作|上班)(?:地点|地址)[为是:：\s]*)[^{}\n]{1,80}?(?:路|街|巷|大道)\s*\d+号/gu,"$1{工作地址}");
    if (/面试|到厂|集合|报到|初试|复试/.test(value) || /^(?:早上|上午|中午|下午|晚上)/.test(value.trim()) && /至|到|[-~～—–]/.test(value)) {
      if (!/工时|上班|下班|班次|工作时间|休息/.test(value)) {
        return value.replace(slot, "{面试时间}");
      }
    }
    return value;
  }).join("");
}

export function companyAliases(values: unknown[]) {
  const aliases = new Set<string>();
  for (const value of values) {
    if (typeof value !== "string") continue;
    const name = value.trim().replace(/[（(][^()（）]*[）)]/gu, "");
    const stem = name.replace(/(?:股份有限公司|有限责任公司|有限公司|集团公司|集团)$/u, "");
    if (stem.length >= 2 && stem !== name) aliases.add(stem);
    const brand = stem.match(/^([\u4e00-\u9fff]{2,8}?)(?:空调|电器|电子|制造|科技|工业|实业|汽车|精密|新能源)/u)?.[1];
    if (brand) aliases.add(brand);
    // A compound factory name can appear in copy under either partner's short name.
    if (name.includes("松下")) aliases.add("松下");
    if (name.includes("万宝") || name.includes("松下")) aliases.add("万宝集团");
  }
  return [...aliases].filter(alias => !/^(工厂|企业|公司|招聘|工作|工业|电子|生产|制造|集团|科技|岗位|面试|广州|深圳)$/.test(alias));
}
