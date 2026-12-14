import { describe, expect, test } from "vitest";
import { spawnSync } from "node:child_process";

describe("db-migrate-cli-help", () => {
  test("db-migrate-cli-help", () => {
    const cli = new URL("../migrate.ts", import.meta.url).pathname; const cwd = new URL("../../..", import.meta.url).pathname;
    const help = spawnSync(process.execPath, ["--import", "tsx", cli, "--help"], { encoding: "utf8", cwd }); expect(help.status).toBe(0); expect(help.stdout).toContain("usage:");
    const bad = spawnSync(process.execPath, ["--import", "tsx", cli, "--url", "postgres://example.com/db"], { encoding: "utf8", cwd }); expect(bad.status).toBe(1); expect(bad.stderr).toContain("refusing");
  });
});
