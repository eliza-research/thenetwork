import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-buildbase-empty-git", () => {
  test("harness-buildbase-empty-git", () => {
    const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("is not a git directory");
    expect(source).toContain("buildBase");
    expect(source).toContain("could not be read as a git directory");
  });
});
