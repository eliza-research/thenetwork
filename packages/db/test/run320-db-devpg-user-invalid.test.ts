import { describe, expect, test } from "vitest";
import { spawnSync } from "node:child_process";

describe("db-devpg-user-invalid", () => {
  test("db-devpg-user-invalid", async () => {
    const mod = new URL("../dev-pg.ts", import.meta.url).href;
    const run = (user: string) => spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `import(${JSON.stringify(mod)}).then(m => console.log(m.DEV_PG_URL))`], { encoding: "utf8", cwd: new URL("../../..", import.meta.url).pathname, env: { ...process.env, USER: user } });
    const bad = run("a/b c"); expect(bad.status).not.toBe(0); expect(bad.stderr).toContain("USER");
    const good = run("gondal"); expect(good.status).toBe(0); expect(good.stdout).toContain("gondal");
  });
});
