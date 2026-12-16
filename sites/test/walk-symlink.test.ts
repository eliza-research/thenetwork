import { describe, expect, test } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { walk } from "../sites.ts";

describe("walk", () => {
  test("lists symlinked files and directories, and survives a link cycle", () => {
    const dir = mkdtempSync(join(tmpdir(), "walk-symlink-"));
    try {
      writeFileSync(join(dir, "real.txt"), "x");
      symlinkSync(join(dir, "real.txt"), join(dir, "link.txt"));
      mkdirSync(join(dir, "sub"));
      writeFileSync(join(dir, "sub", "inner.txt"), "y");
      symlinkSync(join(dir, "sub"), join(dir, "linked-dir"));
      symlinkSync(dir, join(dir, "sub", "cycle"));
      expect(walk(dir)).toEqual(["link.txt", "linked-dir/inner.txt", "real.txt", "sub/inner.txt"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
