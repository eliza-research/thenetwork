import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-stamp-dir-file", () => {
  test("harness-stamp-dir-file", () => {
    const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("exists and is not a directory; remove it");
    expect(source).toContain("buildBase");
  });
});
