import { describe, expect, test } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

describe("db-devpg-dir-symlink-dangerous", () => {
  test("db-devpg-dir-symlink-dangerous", () => {
    const cli = new URL("../dev-pg.ts", import.meta.url).pathname; const cwd = new URL("../../..", import.meta.url).pathname; const parent = mkdtempSync(join(tmpdir(), "pgdirlink-")); const link = join(parent, "pg"); symlinkSync(homedir(), link, "dir"); const bin = mkdtempSync(join(tmpdir(), "pgbin-")); writeFileSync(join(bin, "pg_isready"), "#!/bin/sh\nexit 1\n"); writeFileSync(join(bin, "initdb"), "#!/bin/sh\nexit 1\n"); chmodSync(join(bin, "pg_isready"), 0o755); chmodSync(join(bin, "initdb"), 0o755); const bad = spawnSync(process.execPath, ["--import", "tsx", cli, "up"], { encoding: "utf8", cwd, env: { ...process.env, OBSERVATORY_PG_DIR: link, PG_BIN_DIR: bin } }); expect(bad.status).not.toBe(0); expect(bad.stderr).toContain("OBSERVATORY_PG_DIR");
    const good = spawnSync(process.execPath, ["--import", "tsx", cli, "url"], { encoding: "utf8", cwd, env: { ...process.env, OBSERVATORY_PG_DIR: join(parent, "cluster") } }); expect(good.status).toBe(0); expect(good.stdout).toContain("postgres://");
  });
});
