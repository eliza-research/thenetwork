import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-alignment-devdependencies", () => {
  test("harness-alignment-devdependencies", () => {
    const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("devDependencies");
    expect(source).toContain("readDependencies");
  });
});
