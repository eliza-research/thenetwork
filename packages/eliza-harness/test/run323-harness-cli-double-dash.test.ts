import { describe, expect, test } from "vitest";
import { spawnSync } from "node:child_process";

describe("harness-cli-double-dash", () => {
  test("harness-cli-double-dash", () => {
    const r = spawnSync(process.execPath, ["--experimental-strip-types", new URL("../src/cli.ts", import.meta.url).pathname, "--", "--link"], { encoding: "utf8", env: { ...process.env, NETWORK_ELIZA_DIR: "/tmp/run323-no-eliza" } });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("usage:");
    expect(r.stdout).not.toContain("Run pnpm eliza");
  });
});
