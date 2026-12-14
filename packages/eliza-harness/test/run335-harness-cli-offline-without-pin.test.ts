import { describe, expect, test } from "vitest";
import { spawnSync } from "node:child_process";

describe("harness-cli-offline-without-pin", () => {
  test("harness-cli-offline-without-pin", () => {
    const r = spawnSync(process.execPath, ["--experimental-strip-types", new URL("../src/cli.ts", import.meta.url).pathname, "--link", "--offline"], { encoding: "utf8", env: { ...process.env, NETWORK_ELIZA_DIR: "/tmp/run335-no-eliza" } }); expect(r.status).toBe(1); expect(r.stderr).toContain("usage:");
    const ok = spawnSync(process.execPath, ["--experimental-strip-types", new URL("../src/cli.ts", import.meta.url).pathname, "--pin", "--offline"], { encoding: "utf8", env: { ...process.env, NETWORK_ELIZA_DIR: "/tmp/run335-no-eliza" } }); expect(ok.stderr).not.toContain("usage:");
  });
});
