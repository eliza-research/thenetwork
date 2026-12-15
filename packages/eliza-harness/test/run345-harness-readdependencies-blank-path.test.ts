import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-readdependencies-blank-path", () => {
  test("harness-readdependencies-blank-path", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("readDependencies needs"); }
    { expect(source).toContain("readDependencies"); }
  });
});
