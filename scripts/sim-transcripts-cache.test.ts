import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, test } from "vitest";

const ROOT = resolve(import.meta.dirname, "..");

function runSim(cacheDir: string, extra: readonly string[]): { status: number | null; stdout: string; stderr: string } {
  const env = { ...process.env };
  delete env.SIM_CACHE_DIR;
  delete env.LIVE_TESTS;
  const result = spawnSync(
    process.execPath,
    ["--import", "tsx", "scripts/sim.ts", "--only", "journeys", "--cache-dir", cacheDir, ...extra],
    { cwd: ROOT, encoding: "utf8", env, maxBuffer: 32 * 1024 * 1024, timeout: 110_000 },
  );
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

describe("sim block cache", () => {
  test("a --transcripts run is not served from the block cache", () => {
    const cacheDir = mkdtempSync(join(tmpdir(), "thenetwork-sim-cache-"));
    try {
      const first = runSim(cacheDir, []);
      expect(first.status, first.stderr).toBe(0);
      expect(first.stdout).not.toContain("cached journeys");

      const second = runSim(cacheDir, ["--transcripts"]);
      expect(second.status, second.stderr).toBe(0);
      expect(second.stdout).not.toContain("cached journeys");
      expect(second.stdout).toContain("=== [");
    } finally {
      rmSync(cacheDir, { recursive: true, force: true });
    }
  }, 240_000);
});
