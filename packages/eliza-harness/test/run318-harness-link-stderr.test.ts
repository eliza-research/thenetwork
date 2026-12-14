import { describe, expect, test } from "vitest";
import { spawnSync } from "node:child_process";

describe("harness-link-stderr", () => {
  test("harness-link-stderr", () => {
    const r = spawnSync(process.execPath, ["--experimental-strip-types", new URL("../src/cli.ts", import.meta.url).pathname, "--link"], { encoding: "utf8", env: { ...process.env, NETWORK_ELIZA_DIR: "/tmp/run318-no-eliza" } });
    expect(r.stderr).toContain("Run pnpm eliza");
    expect(r.stdout).not.toContain("Run pnpm eliza");
  });
});
