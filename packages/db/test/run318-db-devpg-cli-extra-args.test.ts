import { describe, expect, test } from "vitest";
import { spawnSync } from "node:child_process";

describe("db-devpg-cli-extra-args", () => {
  test("db-devpg-cli-extra-args", () => {
    const cli = new URL("../dev-pg.ts", import.meta.url).pathname;
    const extra = spawnSync(process.execPath, ["--import", "tsx", cli, "url", "extra"], { encoding: "utf8", cwd: new URL("../../..", import.meta.url).pathname });
    expect(extra.status).toBe(1);
    const plain = spawnSync(process.execPath, ["--import", "tsx", cli, "url"], { encoding: "utf8", cwd: new URL("../../..", import.meta.url).pathname });
    expect(plain.status).toBe(0); expect(plain.stdout).toContain("postgres://");
  });
});
