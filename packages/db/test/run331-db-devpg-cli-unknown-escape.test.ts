import { describe, expect, test } from "vitest";
import { spawnSync } from "node:child_process";

describe("db-devpg-cli-unknown-escape", () => {
  test("db-devpg-cli-unknown-escape", () => {
    const cli = new URL("../dev-pg.ts", import.meta.url).pathname; const cwd = new URL("../../..", import.meta.url).pathname; const bad = spawnSync(process.execPath, ["--import", "tsx", cli, "up\nfake"], { encoding: "utf8", cwd }); expect(bad.status).toBe(1); expect(bad.stderr.trim().split("\n")).toHaveLength(1); expect(bad.stderr).toContain("\\n");
    const good = spawnSync(process.execPath, ["--import", "tsx", cli, "url"], { encoding: "utf8", cwd }); expect(good.status).toBe(0);
  });
});
