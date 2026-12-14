import { describe, expect, test } from "vitest";
import { spawnSync } from "node:child_process";

describe("harness-cli-help", () => {
  test("harness-cli-help", () => {
    const r = spawnSync(process.execPath, ["--experimental-strip-types", new URL("../src/cli.ts", import.meta.url).pathname, "--help"], { encoding: "utf8", env: { ...process.env, NETWORK_ELIZA_DIR: "/tmp/run325-no-eliza" } });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("usage:");
    expect(r.stdout).not.toContain("ready at");
    const short = spawnSync(process.execPath, ["--experimental-strip-types", new URL("../src/cli.ts", import.meta.url).pathname, "-h"], { encoding: "utf8", env: { ...process.env, NETWORK_ELIZA_DIR: "/tmp/run325-no-eliza" } });
    expect(short.status).toBe(0); expect(short.stdout).toContain("usage:");
  });
});
