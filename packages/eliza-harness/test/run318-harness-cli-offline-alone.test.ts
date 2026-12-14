import { describe, expect, test } from "vitest";
import { spawnSync } from "node:child_process";

describe("harness-cli-offline-alone", () => {
  test("harness-cli-offline-alone", () => {
    const r = spawnSync(process.execPath, ["--experimental-strip-types", new URL("../src/cli.ts", import.meta.url).pathname, "--offline"], { encoding: "utf8", env: { ...process.env, NETWORK_ELIZA_DIR: "/tmp/run318-no-eliza" } });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("usage:");
  });
});
