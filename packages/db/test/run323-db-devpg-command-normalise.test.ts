import { describe, expect, test } from "vitest";
import { spawnSync } from "node:child_process";

describe("db-devpg-command-normalise", () => {
  test("db-devpg-command-normalise", () => {
    const cli = new URL("../dev-pg.ts", import.meta.url).pathname;
    const run = spawnSync(process.execPath, ["--import", "tsx", cli, " URL "], { encoding: "utf8", cwd: new URL("../../..", import.meta.url).pathname });
    expect(run.status).toBe(0);
    expect(run.stdout).toContain("postgres://");
  });
});
