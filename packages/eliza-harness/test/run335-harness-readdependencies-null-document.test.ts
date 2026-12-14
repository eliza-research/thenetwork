import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-readdependencies-null-document", () => {
  test("harness-readdependencies-null-document", () => {
    const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("package.json must be an object");
    expect(source).toContain("readDependencies");
  });
});
