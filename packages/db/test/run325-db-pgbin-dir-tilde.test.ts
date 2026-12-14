import { describe, expect, test } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

describe("db-pgbin-dir-tilde", () => {
  test("db-pgbin-dir-tilde", () => {
    const home = mkdtempSync(join(tmpdir(), "pghome-"));
    mkdirSync(join(home, "fakebin"), { recursive: true });
    writeFileSync(join(home, "fakebin", "pg_ctl"), "#!/bin/sh\ntouch \"$HOME/pg-ctl-ran\"\nexit 0\n");
    chmodSync(join(home, "fakebin", "pg_ctl"), 0o755);
    const cluster = mkdtempSync(join(tmpdir(), "pgcluster-"));
    writeFileSync(join(cluster, "PG_VERSION"), "16\n");
    mkdirSync(join(cluster, "postmaster.pid"), { recursive: true });
    const mod = new URL("../dev-pg.ts", import.meta.url).href;
    const r = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `import(${JSON.stringify(mod)}).then(m => m.devPgDown())`], { encoding: "utf8", cwd: new URL("../../..", import.meta.url).pathname, env: { ...process.env, HOME: home, PG_BIN_DIR: "~/fakebin", OBSERVATORY_PG_DIR: cluster, PATH: "/usr/bin:/bin" } });
    expect(r.status).toBe(0);
    expect(existsSync(join(home, "pg-ctl-ran"))).toBe(true);
  });
});
