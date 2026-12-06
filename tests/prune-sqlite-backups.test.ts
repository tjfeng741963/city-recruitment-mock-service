import { describe, expect, it } from "vitest";
import { planRetention } from "../scripts/prune-sqlite-backups.mjs";

const DAY = 86400000;
// 2026-12-06 为基准，往前排
const BASE = Date.UTC(2026, 11, 6);

function entry(daysAgo, tag) {
  return { name: `app.sqlite.pre-${tag}.bak`, mtimeMs: BASE - daysAgo * DAY };
}

describe("备份保留策略", () => {
  it("最近 N 份无条件保留", () => {
    const entries = Array.from({ length: 25 }, (_, i) => entry(i * 0.1, `c${i}`));
    const { keep } = planRetention(entries, 20);
    expect(keep.length).toBeGreaterThanOrEqual(20);
    for (let i = 0; i < 20; i += 1) expect(keep).toContain(`app.sqlite.pre-c${i}.bak`);
  });

  it("更早的按周只留每周最新一份", () => {
    // 同一周内 3 份，只应留最新那份
    const entries = [
      entry(1, "new1"),
      entry(2, "new2"),
      entry(30, "same-week-newest"),
      entry(31, "same-week-old"),
      entry(32, "same-week-oldest"),
    ];
    const { keep, drop } = planRetention(entries, 2);
    expect(keep).toContain("app.sqlite.pre-same-week-newest.bak");
    expect(drop).toContain("app.sqlite.pre-same-week-old.bak");
    expect(drop).toContain("app.sqlite.pre-same-week-oldest.bak");
  });

  it("跨周的各留一份，不会全删", () => {
    const entries = [
      entry(1, "a"),
      entry(2, "b"),
      entry(10, "week-2"),
      entry(18, "week-3"),
      entry(26, "week-4"),
    ];
    const { keep, drop } = planRetention(entries, 2);
    expect(keep).toEqual(
      expect.arrayContaining([
        "app.sqlite.pre-week-2.bak",
        "app.sqlite.pre-week-3.bak",
        "app.sqlite.pre-week-4.bak",
      ]),
    );
    expect(drop).toHaveLength(0);
  });

  it("不足 N 份时一份都不删", () => {
    const entries = [entry(1, "x"), entry(2, "y")];
    const { drop } = planRetention(entries, 20);
    expect(drop).toHaveLength(0);
  });
});
