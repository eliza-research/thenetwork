import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-package-json-duplicate-dependencies", () => {
  test("harness-package-json-duplicate-dependencies", () => {
    const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain('duplicate "dependencies" key');
    expect(source).toContain("readDependencies");
    expect(source).toContain("topKeys");
  });
});
