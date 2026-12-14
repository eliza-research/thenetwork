import { describe, expect, test } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

describe("db-devpgup-foreign-cluster", () => {
  test("db-devpgup-foreign-cluster", () => {
    const cli = new URL("../dev-pg.ts", import.meta.url).pathname; const cwd = new URL("../../..", import.meta.url).pathname; const bin = mkdtempSync(join(tmpdir(), "pgbin-")); writeFileSync(join(bin, "pg_isready"), "#!/bin/sh\nexit 0\n"); chmodSync(join(bin, "pg_isready"), 0o755);
    const dir = mkdtempSync(join(tmpdir(), "pgdir-")); const run = spawnSync(process.execPath, ["--import", "tsx", cli, "up"], { encoding: "utf8", cwd, env: { ...process.env, PG_BIN_DIR: bin, OBSERVATORY_PG_DIR: dir } });
    expect(run.status).not.toBe(0); expect(run.stderr).toContain("already listening");
  });
});
