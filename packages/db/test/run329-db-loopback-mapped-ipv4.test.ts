import { describe, expect, test } from "vitest";
import { spawnSync } from "node:child_process";

describe("db-loopback-mapped-ipv4", () => {
  test("db-loopback-mapped-ipv4", () => {
    const cli = new URL("../migrate.ts", import.meta.url).pathname; const cwd = new URL("../../..", import.meta.url).pathname;
    const mapped = spawnSync(process.execPath, ["--import", "tsx", cli, "--url", "postgres://[::ffff:127.0.0.1]:1/db"], { encoding: "utf8", cwd }); expect(mapped.stderr).not.toContain("refusing to migrate non-local");
    const remote = spawnSync(process.execPath, ["--import", "tsx", cli, "--url", "postgres://example.com/db"], { encoding: "utf8", cwd }); expect(remote.stderr).toContain("refusing to migrate non-local");
  });
});
