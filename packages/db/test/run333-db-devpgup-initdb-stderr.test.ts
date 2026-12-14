import { describe, expect, test } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

describe("db-devpgup-initdb-stderr", () => {
  test("db-devpgup-initdb-stderr", () => {
    const cli = new URL("../dev-pg.ts", import.meta.url).pathname; const bin = mkdtempSync(join(tmpdir(), "pgbin-")); writeFileSync(join(bin, "pg_isready"), "#!/bin/sh\nexit 1\n"); writeFileSync(join(bin, "initdb"), "#!/bin/sh\necho initdb-boom >&2\nexit 1\n"); chmodSync(join(bin, "pg_isready"), 0o755); chmodSync(join(bin, "initdb"), 0o755); const dir = mkdtempSync(join(tmpdir(), "pgup-")); const run = spawnSync(process.execPath, ["--import", "tsx", cli, "up"], { encoding: "utf8", cwd: new URL("../../..", import.meta.url).pathname, env: { ...process.env, OBSERVATORY_PG_DIR: dir, PG_BIN_DIR: bin } }); expect(run.status).not.toBe(0); expect(run.stderr).toContain("initdb-boom");
    const url = spawnSync(process.execPath, ["--import", "tsx", cli, "url"], { encoding: "utf8", cwd: new URL("../../..", import.meta.url).pathname, env: { ...process.env } }); expect(url.status).toBe(0);
  });
});
