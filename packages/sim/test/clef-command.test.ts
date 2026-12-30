import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

const ROOT = join(import.meta.dirname, "..", "..", "..");

function runClef(cmd: string) {
  return spawnSync(process.execPath, ["--import", "tsx", join(ROOT, "packages", "sim", "clef-fit.ts"), cmd], {
    cwd: ROOT,
    encoding: "utf8",
  });
}

describe("clef command dispatch", () => {
  test("a prototype-chain name is not a command", () => {
    for (const cmd of ["toString", "hasOwnProperty", "valueOf", "constructor", "__proto__"]) {
      const res = runClef(cmd);
      expect(res.status, cmd).toBe(2);
      expect(res.stderr, cmd).toContain("usage: pnpm run clef <fit|calibrate|features|audit|synth>");
    }
  }, 60_000);
});
