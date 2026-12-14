import { describe, expect, test } from "vitest";
import { spawnSync } from "node:child_process";

describe("db-loopback-trailing-dot", () => {
  test("db-loopback-trailing-dot", async () => {
    const mig = new URL("../migrate.ts", import.meta.url).pathname;
    const run = (url: string) => spawnSync(process.execPath, ["--import", "tsx", mig, "--url", url], { encoding: "utf8", cwd: new URL("../../..", import.meta.url).pathname });
    expect(run("postgres://u@localhost.:1/db").stderr).not.toContain("non-local");
    expect(run("postgres://u@db.example.com/db").stderr).toContain("non-local");
  });
});
