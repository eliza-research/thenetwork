import { describe, expect, test } from "vitest";
import { spawnSync } from "node:child_process";

describe("db-migrate-cli-duplicate-url", () => {
  test("db-migrate-cli-duplicate-url", () => {
    const cli = new URL("../migrate.ts", import.meta.url).pathname; const cwd = new URL("../../..", import.meta.url).pathname;
    const dup = spawnSync(process.execPath, ["--import", "tsx", cli, "--url", "postgres://localhost/first", "--url", "postgres://localhost/second"], { encoding: "utf8", cwd }); expect(dup.status).toBe(1); expect(dup.stderr).toContain("duplicate --url");
    const single = spawnSync(process.execPath, ["--import", "tsx", cli, "--url", "postgres://example.com/db"], { encoding: "utf8", cwd }); expect(single.status).toBe(1); expect(single.stderr).not.toContain("duplicate --url");
  });
});
