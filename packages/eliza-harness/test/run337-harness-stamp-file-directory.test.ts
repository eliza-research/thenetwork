import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-stamp-file-directory", () => {
  test("harness-stamp-file-directory", () => {
    const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("exists and is a directory; remove it");
    expect(source).toContain("ready.json");
    expect(source).toContain("statSync(stampPath(at.root)).isDirectory()");
  });
});
