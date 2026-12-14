import { describe, expect, test } from "vitest";
import { spawnSync } from "node:child_process";

describe("db-devpg-cli-help", () => {
  test("db-devpg-cli-help", () => {
    const cli = new URL("../dev-pg.ts", import.meta.url).pathname;
    const help = spawnSync(process.execPath, ["--import", "tsx", cli, "--help"], { encoding: "utf8", cwd: new URL("../../..", import.meta.url).pathname });
    expect(help.status).toBe(0); expect(help.stdout).toContain("usage:");
    const url = spawnSync(process.execPath, ["--import", "tsx", cli, "url"], { encoding: "utf8", cwd: new URL("../../..", import.meta.url).pathname });
    expect(url.status).toBe(0); expect(url.stdout).toContain("postgres://");
  });
});
