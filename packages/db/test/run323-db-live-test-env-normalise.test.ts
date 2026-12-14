import { describe, expect, test } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

describe("db-live-test-env-normalise", () => {
  test("db-live-test-env-normalise", () => {
    const cli = new URL("../dev-pg.ts", import.meta.url).pathname;
    const bin = mkdtempSync(join(tmpdir(), "pgbin-"));
    for (const name of ["pg_isready", "initdb"]) { writeFileSync(join(bin, name), "#!/bin/sh\nexit 1\n"); chmodSync(join(bin, name), 0o755); }
    const dir = mkdtempSync(join(tmpdir(), "pgup-"));
    const run = spawnSync(process.execPath, ["--import", "tsx", cli, "up"], { encoding: "utf8", cwd: new URL("../../..", import.meta.url).pathname, env: { ...process.env, OBSERVATORY_PG_DIR: dir, PG_BIN_DIR: bin, LIVE_TEST_EXISTING_POSTGRES_ONLY: " true " } });
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("Start the local test Postgres");
  });
});
