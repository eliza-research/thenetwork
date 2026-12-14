import { describe, expect, test } from "vitest";
import { spawnSync } from "node:child_process";

describe("harness-cli-unknown-arg", () => {
  test("harness-cli-unknown-arg", () => {
    const r = spawnSync(process.execPath, ["--experimental-strip-types", new URL("../src/cli.ts", import.meta.url).pathname, "--bogus"], { encoding: "utf8" });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("usage:");
  });
});
