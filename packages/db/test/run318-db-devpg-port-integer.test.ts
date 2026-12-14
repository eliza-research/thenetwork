import { describe, expect, test } from "vitest";
import { spawnSync } from "node:child_process";

describe("db-devpg-port-integer", () => {
  test("db-devpg-port-integer", () => {
    const mig = new URL("../migrate.ts", import.meta.url).href;
    const run = (port: string) => spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `import(${JSON.stringify(mig)}).then(m => console.log(m.DEV_PG_PORT))`], { encoding: "utf8", cwd: new URL("../../..", import.meta.url).pathname, env: { ...process.env, OBSERVATORY_PG_PORT: port } });
    const bad = run("54339.5"); expect(bad.status).not.toBe(0); expect(bad.stderr).toContain("OBSERVATORY_PG_PORT");
    const good = run("54339"); expect(good.status).toBe(0); expect(good.stdout).toContain("54339");
  });
});
