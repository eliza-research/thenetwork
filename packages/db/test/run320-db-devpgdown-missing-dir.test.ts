import { describe, expect, test } from "vitest";
import { spawnSync } from "node:child_process"; import { mkdtempSync } from "node:fs"; import { tmpdir } from "node:os"; import { join } from "node:path";

describe("db-devpgdown-missing-dir", () => {
  test("db-devpgdown-missing-dir", async () => {
    const cli = new URL("../dev-pg.ts", import.meta.url).pathname;
    const empty = mkdtempSync(join(tmpdir(), "pgdown-"));
    const run = spawnSync(process.execPath, ["--import", "tsx", cli, "down"], { encoding: "utf8", cwd: new URL("../../..", import.meta.url).pathname, env: { ...process.env, OBSERVATORY_PG_DIR: empty } });
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("no dev cluster");
    expect(run.stdout).not.toContain("stopped");
  });
});
