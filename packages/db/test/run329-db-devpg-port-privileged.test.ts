import { describe, expect, test } from "vitest";
import { spawnSync } from "node:child_process";

describe("db-devpg-port-privileged", () => {
  test("db-devpg-port-privileged", () => {
    const cli = new URL("../dev-pg.ts", import.meta.url).pathname; const cwd = new URL("../../..", import.meta.url).pathname;
    const bad = spawnSync(process.execPath, ["--import", "tsx", cli, "url"], { encoding: "utf8", cwd, env: { ...process.env, OBSERVATORY_PG_PORT: "80" } }); expect(bad.status).not.toBe(0); expect(bad.stderr).toContain("OBSERVATORY_PG_PORT");
    const good = spawnSync(process.execPath, ["--import", "tsx", cli, "url"], { encoding: "utf8", cwd, env: { ...process.env, OBSERVATORY_PG_PORT: "54339" } }); expect(good.status).toBe(0); expect(good.stdout).toContain(":54339/");
  });
});
