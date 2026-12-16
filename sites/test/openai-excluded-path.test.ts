import { describe, expect, test } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openAiExcludedFiles } from "../../plugins/build.ts";

describe("openAiExcludedFiles", () => {
  test("a dating-named path is excluded even when its content is clean", () => {
    const dir = mkdtempSync(join(tmpdir(), "openai-excluded-"));
    try {
      writeFileSync(join(dir, "dating-guide.md"), "clean content");
      mkdirSync(join(dir, "slop"));
      writeFileSync(join(dir, "slop", "SKILL.md"), "clean content");
      writeFileSync(join(dir, "friends.md"), "clean content");
      expect(openAiExcludedFiles(dir)).toEqual(["dating-guide.md", join("slop", "SKILL.md")]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
