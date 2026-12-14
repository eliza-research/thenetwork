import { describe, expect, test } from "vitest";
import { spawnSync } from "node:child_process";

describe("mock-cli-port-junk", () => {
  test("mock-cli-port-junk", () => {
    const r = spawnSync(process.execPath, ["--import=tsx", "src/cli.ts", "--port", "4900abc"], { encoding: "utf8", timeout: 10000 });
    expect(r.status).not.toBe(0); expect(r.stderr).toMatch(/--port/);
  });
});
