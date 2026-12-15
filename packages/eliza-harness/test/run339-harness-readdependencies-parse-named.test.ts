import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-readdependencies-parse-named", () => {
  test("harness-readdependencies-parse-named", () => {
    const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("Cannot read dependencies from ${pkgJsonPath}");
    expect(source).toContain("readDependencies");
    expect(source).toContain("not a dependencies record");
  });
});
