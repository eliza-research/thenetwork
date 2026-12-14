import { describe, expect, test } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

describe("db-pgbin-dir-list", () => {
  test("db-pgbin-dir-list", () => {
    const cli = new URL("../dev-pg.ts", import.meta.url).pathname; const empty = mkdtempSync(join(tmpdir(), "pgempty-")); const bin = mkdtempSync(join(tmpdir(), "pgbin-")); writeFileSync(join(bin, "pg_ctl"), "#!/bin/sh\nexit 0\n"); chmodSync(join(bin, "pg_ctl"), 0o755); const dir = mkdtempSync(join(tmpdir(), "pgdown-")); writeFileSync(join(dir, "PG_VERSION"), "16\n"); const run = spawnSync(process.execPath, ["--import", "tsx", cli, "down"], { encoding: "utf8", cwd: new URL("../../..", import.meta.url).pathname, env: { ...process.env, OBSERVATORY_PG_DIR: dir, PG_BIN_DIR: `${empty}${delimiter}${bin}` } }); expect(run.status).toBe(0); expect(run.stdout).toContain("stopped");
    const single = spawnSync(process.execPath, ["--import", "tsx", cli, "down"], { encoding: "utf8", cwd: new URL("../../..", import.meta.url).pathname, env: { ...process.env, OBSERVATORY_PG_DIR: dir, PG_BIN_DIR: bin } }); expect(single.status).toBe(0);
  });
});
