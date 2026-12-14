import { describe, expect, test } from "vitest";
import { spawnSync } from "node:child_process";

describe("db-devpg-user-length", () => {
  test("db-devpg-user-length", () => {
    const cli = new URL("../dev-pg.ts", import.meta.url).pathname; const cwd = new URL("../../..", import.meta.url).pathname; const bad = spawnSync(process.execPath, ["--import", "tsx", cli, "url"], { encoding: "utf8", cwd, env: { ...process.env, USER: "a".repeat(64) } }); expect(bad.status).not.toBe(0); expect(bad.stderr).toContain("USER");
    const good = spawnSync(process.execPath, ["--import", "tsx", cli, "url"], { encoding: "utf8", cwd, env: { ...process.env, USER: "gondal" } }); expect(good.status).toBe(0); expect(good.stdout).toContain("gondal"); const wide = spawnSync(process.execPath, ["--import", "tsx", cli, "url"], { encoding: "utf8", cwd, env: { ...process.env, USER: "\u00e9".repeat(32) } }); expect(wide.status).not.toBe(0); expect(wide.stderr).toContain("USER");
  });
});
