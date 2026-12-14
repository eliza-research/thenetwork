import { describe, expect, test } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

describe("db-devpgdown-stop-failure", () => {
  test("db-devpgdown-stop-failure", () => {
    const cli = new URL("../dev-pg.ts", import.meta.url).pathname;
    const dir = mkdtempSync(join(tmpdir(), "pgdown-"));
    writeFileSync(join(dir, "PG_VERSION"), "16\n");
    const bin = mkdtempSync(join(tmpdir(), "pgbin-"));
    writeFileSync(join(bin, "pg_ctl"), "#!/bin/sh\nexit 3\n");
    chmodSync(join(bin, "pg_ctl"), 0o755);
    const run = spawnSync(process.execPath, ["--import", "tsx", cli, "down"], { encoding: "utf8", cwd: new URL("../../..", import.meta.url).pathname, env: { ...process.env, OBSERVATORY_PG_DIR: dir, PG_BIN_DIR: bin } });
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("pg_ctl stop failed");
    expect(run.stdout).not.toContain("stopped");
  });
});
