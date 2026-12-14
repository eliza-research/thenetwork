import { describe, expect, test } from "vitest";
import { spawnSync } from "node:child_process";

describe("db-loopback-range", () => {
  test("db-loopback-range", () => {
    const mig = new URL("../migrate.ts", import.meta.url).pathname;
    const run = (url: string) => spawnSync(process.execPath, ["--import", "tsx", mig, "--url", url], { encoding: "utf8", cwd: new URL("../../..", import.meta.url).pathname });
    expect(run("postgres://127.0.0.2:1/db").stderr).not.toContain("refusing to migrate non-local");
    expect(run("postgres://example.com:1/db").stderr).toContain("refusing to migrate non-local");
  });
});
