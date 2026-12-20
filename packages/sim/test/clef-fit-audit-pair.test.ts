import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, test } from "vitest";

describe("clef audit scoring inputs", () => {
  test("weights without features (or the reverse) is a usage error, not a silent unscored audit", () => {
    const dir = mkdtempSync(join(tmpdir(), "clef-audit-"));
    try {
      const members = join(dir, "members.jsonl");
      writeFileSync(members, '{"id":"a","photos":["a/1.jpg"]}\n');
      const root = resolve(import.meta.dirname, "../../..");
      for (const extra of [["--weights", join(dir, "w.json")], ["--features", join(dir, "f.jsonl")]]) {
        const run = spawnSync(process.execPath, ["--import", "tsx", join(root, "packages/sim/clef-fit.ts"), "audit", "--members", members, ...extra], {
          cwd: root, encoding: "utf8",
        });
        expect(run.status).toBe(2);
        expect(run.stderr).toContain("--weights and --features go together");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
