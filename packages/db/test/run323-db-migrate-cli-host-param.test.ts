import { describe, expect, test } from "vitest";
import { spawnSync } from "node:child_process";

describe("db-migrate-cli-host-param", () => {
  test("db-migrate-cli-host-param", () => {
    const mig = new URL("../migrate.ts", import.meta.url).pathname;
    const run = (url: string) => spawnSync(process.execPath, ["--import", "tsx", mig, "--url", url], { encoding: "utf8", cwd: new URL("../../..", import.meta.url).pathname });
    expect(run("postgres://localhost:1/db?host=example.com").stderr).toContain("host parameter");
    expect(run("postgres://localhost:1/db").stderr).not.toContain("host parameter");
  });
});
