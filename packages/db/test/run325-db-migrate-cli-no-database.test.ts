import { describe, expect, test } from "vitest";
import { spawnSync } from "node:child_process";

describe("db-migrate-cli-no-database", () => {
  test("db-migrate-cli-no-database", () => {
    const cli = new URL("../migrate.ts", import.meta.url).pathname;
    const run = (url: string) => spawnSync(process.execPath, ["--import", "tsx", cli, "--url", url], { encoding: "utf8", cwd: new URL("../../..", import.meta.url).pathname });
    const bare = run("postgres://localhost:1");
    expect(bare.status).toBe(1); expect(bare.stderr).toContain("no database name");
    const doubled = run("postgres://localhost:1//");
    expect(doubled.status).toBe(1); expect(doubled.stderr).toContain("no database name");
    const named = run("postgres://localhost:1/db");
    expect(named.stderr).not.toContain("no database name");
  });
});
