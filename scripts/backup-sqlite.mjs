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
import { createHash, randomUUID } from "node:crypto";
import {
  chownSync, copyFileSync, createReadStream, existsSync, linkSync, lstatSync, mkdirSync,
  readdirSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync,
} from "node:fs";
import { dirname, join, basename } from "node:path";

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
  if (existsSync(dst)) throw new Error("Backup already exists");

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
    throw new Error("Incomplete database backup");
  }
}

async function digest(file) {
  const hash = createHash("sha256");
  for await (const part of createReadStream(file)) hash.update(part);
  return hash.digest("hex");
}

// Reuse identical files only between backups. Never link to live uploads.
async function copyAssets(root, target, previous, relative, manifest) {
  const source = join(root, relative);
  const stat = lstatSync(source, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isDirectory()) throw new Error("Invalid asset directory");
  const folder = join(target, relative);
  mkdirSync(folder, { recursive: true });
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    const file = join(relative, entry.name);
    if (entry.isDirectory()) {
      await copyAssets(root, target, previous, file, manifest);
      continue;
    }
    if (!entry.isFile()) throw new Error("Unsupported asset type");
    const original = join(root, file);
    const dest = join(target, file);
    const old = previous && join(previous, file);
    const hash = await digest(original);
    if (old && lstatSync(old, { throwIfNoEntry: false })?.isFile() && await digest(old) === hash) {
      linkSync(old, dest);
    } else {
      copyFileSync(original, dest);
      if (await digest(dest) !== hash) throw new Error("Asset verification failed");
    }
    manifest.push({ file, sha256: hash });
  }
}

async function deploymentBackup() {
  const root = dirname(src);
  const assets = dst + ".assets";
  const previous = readdirSync(root, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && /^app\.sqlite\.pre-.+\.bak\.assets$/.test(entry.name))
    .map(entry => join(root, entry.name))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];
  const folders = [""];
  const outputs = [];
  const staged = [];
  const manifest = [];
  if (existsSync(assets) || existsSync(dst)) throw new Error("Backup already exists");
  mkdirSync(assets, { mode: 0o700 });
  try {
    function stage(source, target) {
      if (existsSync(target)) throw new Error("Backup already exists");
      const temporary = target + ".tmp-" + randomUUID();
      staged.push({ temporary, target });
      backup(source, temporary);
      const owner = statSync(source);
      if (process.getuid?.() === 0) chownSync(temporary, owner.uid, owner.gid);
      return temporary;
    }
    const snapshot = new DatabaseSync(stage(src, dst), { readOnly: true });
    try {
      if (snapshot.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='enterprise'").get()) {
        for (const { directory } of snapshot.prepare("SELECT directory FROM enterprise").all()) {
          if (!/^[a-f0-9-]{36}$/.test(directory)) throw new Error("Invalid enterprise directory");
          folders.push(join("enterprises", directory));
        }
      }
    } finally {
      snapshot.close();
    }
    for (const folder of folders) {
      if (folder) {
        const dir = join(root, folder);
        stage(join(dir, "business.sqlite"), join(dir, basename(dst).replace(/^app\./, "business.")));
      }
      for (const kind of ["media", "uploads"]) {
        await copyAssets(root, assets, previous, join(folder, kind), manifest);
      }
    }
    writeFileSync(join(assets, "manifest.json"), JSON.stringify(manifest));
    // Publish the platform backup last. Its presence marks a complete release snapshot.
    for (const { temporary, target } of staged.reverse()) {
      renameSync(temporary, target);
      outputs.push(target);
    }
    console.log(JSON.stringify({ databases: folders.length, assets: manifest.length, verified: true }));
  } catch (error) {
    for (const { temporary } of staged) rmSync(temporary, { force: true });
    for (const file of outputs) unlinkSync(file);
    rmSync(assets, { recursive: true, force: true });
    throw error;
  }
}

if (basename(src) === "app.sqlite" && /^app\.sqlite\.pre-.+\.bak$/.test(basename(dst))) {
  await deploymentBackup();
} else {
  backup(src, dst);
}
