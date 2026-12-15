import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-cms-keys", () => {
  test("harness-isolated-env-cms-keys", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("CONTENTFUL_ACCESS_TOKEN"); }
    { expect(source).toContain("isolatedEnv"); }
  });
});
