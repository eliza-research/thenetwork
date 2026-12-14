import { describe, expect, test } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

describe("db-pgbin-relative-dir", () => {
  test("db-pgbin-relative-dir", () => {
    const cli = new URL("../dev-pg.ts", import.meta.url).pathname; const repo = new URL("../../..", import.meta.url).pathname.replace(/\/$/, ""); const bin = join(repo, "packages/db/run329-bin"); expect(existsSync(bin)).toBe(false); mkdirSync(bin, { recursive: true });
    const marker = join(bin, "stopped"); writeFileSync(join(bin, "pg_ctl"), `#!/bin/sh\ntouch "${marker}"\nexit 0\n`); chmodSync(join(bin, "pg_ctl"), 0o755);
    try { const run = spawnSync(process.execPath, ["--import", "tsx", cli, "down"], { encoding: "utf8", cwd: tmpdir(), env: { ...process.env, PG_BIN_DIR: "packages/db/run329-bin" } }); expect(run.status).toBe(0); expect(existsSync(marker)).toBe(true); } finally { rmSync(bin, { recursive: true, force: true }); }
  });
});
