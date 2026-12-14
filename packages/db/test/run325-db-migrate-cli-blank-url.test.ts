import { describe, expect, test } from "vitest";
import { spawnSync } from "node:child_process";

describe("db-migrate-cli-blank-url", () => {
  test("db-migrate-cli-blank-url", () => {
    const cli = new URL("../migrate.ts", import.meta.url).pathname;
    const env = { ...process.env, NETWORK_DATABASE_URL: "postgres://localhost:1/db" };
    const blank = spawnSync(process.execPath, ["--import", "tsx", cli, "--url", ""], { encoding: "utf8", cwd: new URL("../../..", import.meta.url).pathname, env });
    expect(blank.status).toBe(1); expect(blank.stderr).toContain("blank --url");
    const plain = spawnSync(process.execPath, ["--import", "tsx", cli], { encoding: "utf8", cwd: new URL("../../..", import.meta.url).pathname, env });
    expect(plain.stderr).not.toContain("blank --url");
  });
});
