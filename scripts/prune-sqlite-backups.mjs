#!/usr/bin/env node
/**
 * SQLite 部署前备份的保留策略。
 *
 * 每次部署都会在 data/ 生成一份 app.sqlite.pre-<commit>-<时间>.bak（约 6MB）。
 * 一天部署几次，几个月就是几百份、几百 MB（2026-12-06 实测 321 份 / 625MB）。
 *
 * 规则：最近 keepRecent 份全留；更早的按 ISO 周（年-周）只留每周最新一份。
 * 其余删除。默认只打印计划，加 --apply 才真删。
 *
 * 用法：node scripts/prune-sqlite-backups.mjs <dataDir> [--keep 20] [--apply]
 */
import { existsSync, readdirSync, rmSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";

const PATTERN = /^app\.sqlite\.pre-.+\.bak$/;

function isoWeek(mtimeMs) {
  const date = new Date(mtimeMs);
  const target = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const day = target.getUTCDay() || 7;
  target.setUTCDate(target.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(target.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((target - yearStart) / 86400000 + 1) / 7);
  return `${target.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}

/** 纯函数：给定 {name, mtimeMs} 列表，算出留哪些、删哪些。 */
export function planRetention(entries, keepRecent = 20) {
  const sorted = [...entries].sort((a, b) => b.mtimeMs - a.mtimeMs);
  const keep = sorted.slice(0, keepRecent).map((e) => e.name);
  const seenWeeks = new Set();
  for (const entry of sorted.slice(keepRecent)) {
    const week = isoWeek(entry.mtimeMs);
    if (seenWeeks.has(week)) continue;
    seenWeeks.add(week);
    keep.push(entry.name);
  }
  const kept = new Set(keep);
  return { keep, drop: sorted.filter((e) => !kept.has(e.name)).map((e) => e.name) };
}

function main(argv) {
  const args = argv.slice(2);
  const dir = args.find((a) => !a.startsWith("--"));
  const apply = args.includes("--apply");
  const keepIndex = args.indexOf("--keep");
  const keepRecent = keepIndex >= 0 ? Number(args[keepIndex + 1]) : 20;
  if (!dir) {
    console.error("usage: prune-sqlite-backups.mjs <dataDir> [--keep 20] [--apply]");
    return 2;
  }

  const entries = readdirSync(dir)
    .filter((name) => PATTERN.test(name))
    .map((name) => ({ name, mtimeMs: statSync(join(dir, name)).mtimeMs }));
  if (entries.length === 0) {
    console.log("[prune-backups] no backups found");
    return 0;
  }

  const { keep, drop } = planRetention(entries, keepRecent);
  console.log(`[prune-backups] total=${entries.length} keep=${keep.length} drop=${drop.length}`);
  if (!apply) {
    console.log("[prune-backups] dry run; pass --apply to delete");
    return 0;
  }
  const companies = join(dir, "enterprises");
  const folders = existsSync(companies) ? readdirSync(companies, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && /^[a-f0-9-]{36}$/.test(entry.name)) : [];
  let removed = 0;
  for (const name of drop) {
    try {
      unlinkSync(join(dir, name));
      rmSync(join(dir, name + ".assets"), { recursive: true, force: true });
      for (const folder of folders) {
        rmSync(join(companies, folder.name, name.replace(/^app\./, "business.")), { force: true });
      }
      removed += 1;
    } catch (error) {
      console.error(`[prune-backups] failed to remove ${name}: ${error.message}`);
    }
  }
  console.log(`[prune-backups] removed=${removed}`);
  return 0;
}

if (process.argv[1] && process.argv[1].endsWith("prune-sqlite-backups.mjs")) {
  process.exit(main(process.argv));
}
