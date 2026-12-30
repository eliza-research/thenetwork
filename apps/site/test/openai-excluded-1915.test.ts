import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openAiExcludedFiles } from "../build-plugins.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("openAiExcludedFiles", () => {
  it("an excluded name and a symlinked excluded file are both reported", () => {
    const root = mkdtempSync(join(tmpdir(), "openai-plugin-"));
    const outside = mkdtempSync(join(tmpdir(), "openai-outside-"));
    dirs.push(root, outside);
    writeFileSync(join(root, "love-letter.txt"), "plain words");
    writeFileSync(join(outside, "notes.txt"), "dating words");
    symlinkSync(join(outside, "notes.txt"), join(root, "notes.txt"));
    expect(openAiExcludedFiles(root)).toEqual(["love-letter.txt", "notes.txt"]);
  });
});
