import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-gen-spec-missing", () => {
  test("harness-gen-spec-missing", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("spec generator is missing"); }
    { expect(source).toContain("buildBase"); }
  });
});
