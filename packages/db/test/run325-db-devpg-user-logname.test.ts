import { describe, expect, test } from "vitest";
import { spawnSync } from "node:child_process";

describe("db-devpg-user-logname", () => {
  test("db-devpg-user-logname", () => {
    const mod = new URL("../dev-pg.ts", import.meta.url).href;
    const run = (env: Record<string, string>) => spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `import(${JSON.stringify(mod)}).then(m => console.log(m.DEV_PG_URL))`], { encoding: "utf8", cwd: new URL("../../..", import.meta.url).pathname, env: { ...process.env, ...env } });
    expect(run({ USER: "", LOGNAME: "gondal" }).stdout).toContain("gondal@");
    expect(run({ USER: "gondal", LOGNAME: "other" }).stdout).toContain("gondal@");
  });
});
