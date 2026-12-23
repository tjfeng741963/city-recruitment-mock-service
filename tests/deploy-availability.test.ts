import { readFileSync } from "node:fs";
import { expect, test } from "vitest";

test("production builds the application image while the existing services still run", () => {
  const workflow = readFileSync(new URL("../.github/workflows/deploy.yml", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const cutover = workflow.slice(workflow.indexOf("      - name: Deploy\n"), workflow.indexOf("      - name: Deploy systemd backend"));
  const commands = cutover.split("\n").map(line => line.trim());
  const build = commands.findIndex(line => /^REA_COMMIT=.* docker compose .* build$/.test(line));
  const stop = commands.findIndex(line => /^docker compose .* stop app api\b/.test(line));
  const backup = commands.findIndex(line => /^node \/scripts\/backup-sqlite\.mjs\b/.test(line));
  const start = commands.findIndex(line => /^docker compose .* up -d --no-build\b/.test(line));

  expect(build).toBeGreaterThanOrEqual(0);
  expect(stop).toBeGreaterThan(build);
  expect(commands.slice(build, stop)).toContain("trap restore_before_cutover EXIT");
  expect(commands.slice(build, stop)).toContain("docker compose -f docker-compose.production.yml start app api >&2");
  expect(commands[stop]).not.toContain("|| true");
  expect(commands.slice(backup, start)).toContain("trap - EXIT");
  expect(backup).toBeGreaterThan(stop);
  expect(start).toBeGreaterThan(backup);
});
