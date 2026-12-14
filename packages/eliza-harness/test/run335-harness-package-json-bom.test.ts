import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-package-json-bom", () => {
  test("harness-package-json-bom", () => {
    const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("\\uFEFF");
    expect(source).toContain("readDependencies");
  });
});
