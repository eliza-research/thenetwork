import { describe, expect, test } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

describe("db-devpg-dir-file", () => {
  test("db-devpg-dir-file", () => {
    const parent = mkdtempSync(join(tmpdir(), "pgdirfile-"));
    const file = join(parent, "pg");
    writeFileSync(file, "not a cluster");
    const mod = new URL("../dev-pg.ts", import.meta.url).href;
    const r = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `import(${JSON.stringify(mod)}).then(m => m.devPgUp())`], { encoding: "utf8", cwd: new URL("../../..", import.meta.url).pathname, env: { ...process.env, OBSERVATORY_PG_DIR: file } });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("not a directory");
  });
});
