import { describe, expect, test } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

describe("harness-cli-prepare-error-shape", () => {
  test("harness-cli-prepare-error-shape", () => {
    const dir = mkdtempSync(join(tmpdir(), "cliprep-")); const file = join(dir, "file"); writeFileSync(file, "x"); const cli = new URL("../src/cli.ts", import.meta.url).pathname; const run = spawnSync(process.execPath, ["--experimental-strip-types", cli], { encoding: "utf8", env: { ...process.env, NETWORK_ELIZA_DIR: join(file, "eliza"), NETWORK_ELIZA_SOURCE: join(dir, "missing") } }); expect(run.status).toBe(1); expect(run.stderr).not.toContain("\n    at "); expect(run.stderr.trim().split("\n").length).toBe(1);
    const pin = spawnSync(process.execPath, ["--experimental-strip-types", cli, "--pin", "--offline"], { encoding: "utf8", env: { ...process.env, NETWORK_ELIZA_DIR: join(dir, "eliza") } }); expect(pin.status).toBe(1); expect(pin.stderr.length).toBeGreaterThan(0);
  });
});
