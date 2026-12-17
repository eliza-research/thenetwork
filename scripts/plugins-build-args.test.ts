import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

const src = readFileSync(join(import.meta.dirname, "..", "plugins", "build.ts"), "utf8");

describe("plugins build arguments", () => {
  test("an unknown or mistyped flag is refused instead of falling through to write mode", () => {
    expect(src).toContain('if (args.length > 1 || args.some(a => a !== "--check"))');
    expect(src).toContain('console.error("usage: plugins/build.ts [--check]");');
    expect(src).not.toContain('const check = process.argv.includes("--check");');
  });
});
