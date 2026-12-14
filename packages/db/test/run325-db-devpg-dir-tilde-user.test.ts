import { describe, expect, test } from "vitest";
import { spawnSync } from "node:child_process";

describe("db-devpg-dir-tilde-user", () => {
  test("db-devpg-dir-tilde-user", () => {
    const mod = new URL("../dev-pg.ts", import.meta.url).href;
    const run = (dir: string) => spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `import(${JSON.stringify(mod)}).then(m => console.log(m.DEV_PG_DIR))`], { encoding: "utf8", cwd: new URL("../../..", import.meta.url).pathname, env: { ...process.env, OBSERVATORY_PG_DIR: dir } });
    const bad = run("~other/pg");
    expect(bad.status).not.toBe(0); expect(bad.stderr).toContain("OBSERVATORY_PG_DIR");
    expect(run("/tmp/run325-pg").stdout).toContain("/tmp/run325-pg");
    expect(run("~/run325-pg").stdout).toContain(`${process.env.HOME}/run325-pg`);
  });
});
