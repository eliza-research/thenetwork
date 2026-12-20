import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, test } from "vitest";

describe("clef jsonl input", () => {
  test("a malformed row after blank lines is reported at its file line", () => {
    const dir = mkdtempSync(join(tmpdir(), "clef-jsonl-"));
    try {
      const members = join(dir, "members.jsonl");
      writeFileSync(members, '{"id":"a","overall":0.5}\n\n\nnot json\n');
      const root = resolve(import.meta.dirname, "../../..");
      const run = spawnSync(process.execPath, ["--import", "tsx", join(root, "packages/sim/clef-fit.ts"), "audit", "--members", members], {
        cwd: root, encoding: "utf8",
      });
      expect(run.status).toBe(2);
      expect(run.stderr).toContain(`${members}:4: not JSON`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
