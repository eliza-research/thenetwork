import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-fetch-branch-commit-missing", () => {
  test("harness-fetch-branch-commit-missing", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("was not fetched"); }
    { expect(source).toContain("buildBase"); }
  });
});
