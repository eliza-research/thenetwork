import { describe, expect, test } from "vitest";
import { spawnSync } from "node:child_process";

describe("db-devpg-dir-relative-tilde", () => {
  test("db-devpg-dir-relative-tilde", async () => {
    const mod = new URL("../dev-pg.ts", import.meta.url).href;
    const run = (dir: string) => spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `import(${JSON.stringify(mod)}).then(m => console.log(m.DEV_PG_DIR))`], { encoding: "utf8", cwd: new URL("../../..", import.meta.url).pathname, env: { ...process.env, OBSERVATORY_PG_DIR: dir } });
    expect(run("runs/pg2").stdout.trim()).toMatch(/\/runs\/pg2$/);
    expect(run("runs/pg2").stdout).not.toContain("/~");
    expect(run("~/pg2").stdout.trim()).toMatch(/\/pg2$/);
    expect(run("~/pg2").stdout).not.toContain("/~/");
  });
});
