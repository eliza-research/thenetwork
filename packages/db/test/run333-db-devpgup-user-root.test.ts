import { describe, expect, test } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

describe("db-devpgup-user-root", () => {
  test("db-devpgup-user-root", () => {
    const cli = new URL("../dev-pg.ts", import.meta.url).pathname; const dir = mkdtempSync(join(tmpdir(), "pgroot-")); const run = spawnSync(process.execPath, ["--import", "tsx", cli, "up"], { encoding: "utf8", cwd: new URL("../../..", import.meta.url).pathname, env: { ...process.env, USER: "root", OBSERVATORY_PG_DIR: dir } }); expect(run.status).not.toBe(0); expect(run.stderr).toContain("cannot run as root");
    const url = spawnSync(process.execPath, ["--import", "tsx", cli, "url"], { encoding: "utf8", cwd: new URL("../../..", import.meta.url).pathname, env: { ...process.env, USER: "postgres" } }); expect(url.status).toBe(0); expect(url.stdout).toContain("postgres://postgres@");
  });
});
