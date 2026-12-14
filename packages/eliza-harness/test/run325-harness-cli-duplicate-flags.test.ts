import { describe, expect, test } from "vitest";
import { spawnSync } from "node:child_process";

describe("harness-cli-duplicate-flags", () => {
  test("harness-cli-duplicate-flags", () => {
    const dup = spawnSync(process.execPath, ["--experimental-strip-types", new URL("../src/cli.ts", import.meta.url).pathname, "--pin", "--pin", "--offline"], { encoding: "utf8", env: { ...process.env, NETWORK_ELIZA_DIR: "/tmp/run325-no-eliza" } });
    expect(dup.status).toBe(1);
    expect(dup.stderr).toContain("usage:");
    const plain = spawnSync(process.execPath, ["--experimental-strip-types", new URL("../src/cli.ts", import.meta.url).pathname, "--pin", "--offline"], { encoding: "utf8", env: { ...process.env, NETWORK_ELIZA_DIR: "/tmp/run325-no-eliza" } });
    expect(plain.stderr).not.toContain("usage:");
    const single = spawnSync(process.execPath, ["--experimental-strip-types", new URL("../src/cli.ts", import.meta.url).pathname, "--offline"], { encoding: "utf8", env: { ...process.env, NETWORK_ELIZA_DIR: "/tmp/run325-no-eliza" } });
    expect(single.stderr).not.toContain("usage:");
  });
});
