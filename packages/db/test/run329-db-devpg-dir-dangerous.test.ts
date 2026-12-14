import { describe, expect, test } from "vitest";
import { spawnSync } from "node:child_process";

describe("db-devpg-dir-dangerous", () => {
  test("db-devpg-dir-dangerous", () => {
    const cli = new URL("../dev-pg.ts", import.meta.url).pathname; const cwd = new URL("../../..", import.meta.url).pathname;
    const bad = spawnSync(process.execPath, ["--import", "tsx", cli, "url"], { encoding: "utf8", cwd, env: { ...process.env, OBSERVATORY_PG_DIR: "/" } }); expect(bad.status).not.toBe(0); expect(bad.stderr).toContain("OBSERVATORY_PG_DIR");
    const good = spawnSync(process.execPath, ["--import", "tsx", cli, "url"], { encoding: "utf8", cwd, env: { ...process.env, OBSERVATORY_PG_DIR: "/tmp/pg-probe" } }); expect(good.status).toBe(0); expect(good.stdout).toContain("postgres://");
  });
});
