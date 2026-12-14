import { describe, expect, test } from "vitest";
import { spawnSync } from "node:child_process";

describe("db-pgbin-dir-wrong", () => {
  test("db-pgbin-dir-wrong", async () => {
    const cli = new URL("../dev-pg.ts", import.meta.url).pathname;
    const run = spawnSync(process.execPath, ["--import", "tsx", cli, "down"], { encoding: "utf8", cwd: new URL("../../..", import.meta.url).pathname, env: { ...process.env, PG_BIN_DIR: "/nonexistent-pg-bin" } });
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("PG_BIN_DIR");
  });
});
