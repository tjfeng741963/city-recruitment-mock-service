// 备份 SQLite 并校验结果。
//
// 为什么不用 node:sqlite 的 backup()：实测在容器里跑出过只有 100 字节文件头、
// 0 页、sqlite_master 为空的空壳文件，而 PRAGMA integrity_check 对空库仍然返回 ok。
// 部署脚本据此以为备份成功，实际上没有任何东西被保护。
//
// VACUUM INTO 是单文件原子写出：不带 journal、不做增量，产出的就是一个完整可用的库。
//
// 用法：node backup-sqlite.mjs <源库> <目标备份>
import { DatabaseSync } from "node:sqlite";
import { chownSync, existsSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { dirname, join, basename } from "node:path";
import { planRetention } from "./prune-sqlite-backups.mjs";

const [src, dst] = process.argv.slice(2);
if (!src || !dst) {
  console.error("usage: backup-sqlite.mjs <src> <dst>");
  process.exit(2);
}
if (!existsSync(src)) {
  console.error(`source not found: ${src}`);
  process.exit(2);
}
function backup(src, dst) {
  // VACUUM INTO 要求目标不存在
  if (existsSync(dst)) unlinkSync(dst);

  const db = new DatabaseSync(src, { readOnly: true });
  let expected;
  try {
    expected = db.prepare("SELECT COUNT(*) AS c FROM sqlite_master WHERE type='table'").get().c;
    db.exec(`VACUUM INTO '${dst.replace(/'/g, "''")}'`);
  } finally {
    db.close();
  }

  const check = new DatabaseSync(dst, { readOnly: true });
  let actual, integrity, pages;
  try {
    actual = check.prepare("SELECT COUNT(*) AS c FROM sqlite_master WHERE type='table'").get().c;
    integrity = check.prepare("PRAGMA integrity_check").get().integrity_check;
    pages = check.prepare("PRAGMA page_count").get().page_count;
  } finally {
    check.close();
  }

  const size = statSync(dst).size;
  const ok = actual === expected && actual > 0 && integrity === "ok" && pages > 0;

  console.log(JSON.stringify({ dst, size, pages, integrity, tables: actual, expected, ok }));

  if (!ok) {
    console.error(
      `backup verification failed: tables=${actual}/${expected} pages=${pages} integrity=${integrity}`,
    );
    process.exit(1);
  }
}

backup(src, dst);

// The deployment stops writers before this snapshot. Back up every registered
// enterprise (including suspended ones) against the same release and timestamp.
if (basename(src) === "app.sqlite" && basename(dst).startsWith("app.sqlite.pre-")) {
  const snapshot = new DatabaseSync(dst, { readOnly: true });
  try {
    if (snapshot.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='enterprise'").get()) {
      for (const { directory } of snapshot.prepare("SELECT directory FROM enterprise").all()) {
        if (!/^[a-f0-9-]{36}$/.test(directory)) throw new Error("Invalid enterprise directory");
        const root = join(dirname(src), "enterprises", directory);
        const source = join(root, "business.sqlite");
        const target = join(root, basename(dst).replace(/^app\./, "business."));
        const owner = statSync(source);
        backup(source, target);
        if (process.getuid?.() === 0) chownSync(target, owner.uid, owner.gid);
        const entries = readdirSync(root)
          .filter((name) => /^business\.sqlite\.pre-.+\.bak$/.test(name))
          .map((name) => ({ name, mtimeMs: statSync(join(root, name)).mtimeMs }));
        for (const name of planRetention(entries).drop) unlinkSync(join(root, name));
      }
    }
  } finally {
    snapshot.close();
  }
}
