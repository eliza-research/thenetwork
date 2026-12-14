import { describe, expect, test } from "vitest";
import { spawnSync } from "node:child_process";

describe("db-migrate-cli-unknown-arg", () => {
  test("db-migrate-cli-unknown-arg", async () => {
    const mig = new URL("../migrate.ts", import.meta.url).pathname;
    const run = spawnSync(process.execPath, ["--import", "tsx", mig, "--bogus"], { encoding: "utf8", cwd: new URL("../../..", import.meta.url).pathname });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("usage: migrate.ts");
    expect(run.stderr).toContain("--url");
  });
});
