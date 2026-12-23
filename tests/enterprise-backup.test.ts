import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test } from "vitest";

test("restores database and media snapshots together and discards failed backup attempts", () => {
  const root = mkdtempSync(join(tmpdir(), "recruitment-snapshot-"));
  const directory = "a".repeat(36);
  const company = join("enterprises", directory);
  const platform = join(root, "app.sqlite");
  const tenant = join(root, company, "business.sqlite");
  const file = (name: string) => platform + ".pre-" + name + ".bak";
  const snapshot = (name: string) => execFileSync(process.execPath, ["scripts/backup-sqlite.mjs", platform, file(name)], { stdio: "pipe" });
  try {
    const db = new DatabaseSync(platform);
    db.exec("CREATE TABLE enterprise(directory TEXT)");
    db.prepare("INSERT INTO enterprise VALUES (?)").run(directory);
    db.close();
    mkdirSync(dirname(tenant), { recursive: true });
    const business = new DatabaseSync(tenant);
    business.exec("CREATE TABLE records(id INTEGER); INSERT INTO records VALUES (1)");
    business.close();
    const files = ["media/template-assets/demo.png", "uploads/data.jpg", join(company, "media/demo.mp4"), join(company, "uploads/data.jpg")];
    for (const relative of files) {
      mkdirSync(dirname(join(root, relative)), { recursive: true });
      writeFileSync(join(root, relative), relative);
    }
    snapshot("one");
    writeFileSync(join(root, files[0]), "replacement");
    snapshot("two");
    expect(readFileSync(join(file("one") + ".assets", files[0]), "utf8")).toBe(files[0]);
    expect(readFileSync(join(file("two") + ".assets", files[0]), "utf8")).toBe("replacement");
    rmSync(tenant);
    expect(() => snapshot("broken")).toThrow();
    expect(existsSync(file("broken"))).toBe(false);
    expect(existsSync(file("broken") + ".assets")).toBe(false);
    const restore = join(root, "restore");
    cpSync(file("one") + ".assets", restore, { recursive: true });
    cpSync(file("one"), join(restore, "app.sqlite"));
    cpSync(tenant + ".pre-one.bak", join(restore, company, "business.sqlite"));
    const copy = new DatabaseSync(join(restore, "app.sqlite"), { readOnly: true });
    const restoredDir = String(copy.prepare("SELECT directory FROM enterprise").get()?.directory);
    copy.close();
    const records = new DatabaseSync(join(restore, "enterprises", restoredDir, "business.sqlite"), { readOnly: true });
    expect(records.prepare("SELECT id FROM records").get()?.id).toBe(1);
    records.close();
    for (const relative of files) expect(readFileSync(join(restore, relative), "utf8")).toBe(relative);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
