import { describe, expect, test } from "vitest";
import { spawnSync } from "node:child_process";

describe("db-migrate-cli-scheme", () => {
  test("db-migrate-cli-scheme", () => {
    const cli = new URL("../migrate.ts", import.meta.url).pathname;
    const r = spawnSync(process.execPath, ["--import", "tsx", cli, "--url", "http://localhost:1/x"], { encoding: "utf8", cwd: new URL("../../..", import.meta.url).pathname, timeout: 15000 });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("non-postgres");
  });
});
