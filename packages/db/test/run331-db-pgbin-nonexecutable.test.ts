import { describe, expect, test } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

describe("db-pgbin-nonexecutable", () => {
  test("db-pgbin-nonexecutable", () => {
    const cli = new URL("../dev-pg.ts", import.meta.url).pathname; const bin = mkdtempSync(join(tmpdir(), "pgbin-")); writeFileSync(join(bin, "pg_ctl"), "not a binary\n"); chmodSync(join(bin, "pg_ctl"), 0o644); const dir = mkdtempSync(join(tmpdir(), "pgdown-")); writeFileSync(join(dir, "PG_VERSION"), "16\n"); const run = spawnSync(process.execPath, ["--import", "tsx", cli, "down"], { encoding: "utf8", cwd: new URL("../../..", import.meta.url).pathname, env: { ...process.env, OBSERVATORY_PG_DIR: dir, PG_BIN_DIR: bin, PATH: "" } }); expect(run.status).not.toBe(0); expect(run.stderr).toContain("not found");
    const good = spawnSync(process.execPath, ["--import", "tsx", cli, "url"], { encoding: "utf8", cwd: new URL("../../..", import.meta.url).pathname, env: { ...process.env } }); expect(good.status).toBe(0);
  });
});
