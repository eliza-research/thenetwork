import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-education-keys", () => {
  test("harness-isolated-env-education-keys", () => {
    const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("CANVAS_API_TOKEN");
    expect(source).toContain("isolatedEnv");
  });
});
