import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-readdependencies-shape", () => {
  test("harness-readdependencies-shape", () => {
    const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("dependencies must be an object");
    expect(source).toContain("readDependencies");
    expect(source).toContain("package.json must be an object"); expect(source).toContain("dependencies values must be strings");
  });
});
