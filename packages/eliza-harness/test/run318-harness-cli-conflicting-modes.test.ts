import { describe, expect, test } from "vitest";
import { spawnSync } from "node:child_process";

describe("harness-cli-conflicting-modes", () => {
  test("harness-cli-conflicting-modes", () => {
    const cli = new URL("../src/cli.ts", import.meta.url).pathname;
    const both = spawnSync(process.execPath, ["--experimental-strip-types", cli, "--link", "--ready"], { encoding: "utf8" });
    expect(both.status).toBe(1); expect(both.stderr).toContain("usage:");
    const one = spawnSync(process.execPath, ["--experimental-strip-types", cli, "--ready"], { encoding: "utf8", env: { ...process.env, NETWORK_ELIZA_DIR: "/tmp/run318-no-eliza" } });
    expect(one.stderr).not.toContain("usage:");
  });
});
