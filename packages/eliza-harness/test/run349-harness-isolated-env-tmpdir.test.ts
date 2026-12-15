import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-tmpdir", () => {
  test("harness-isolated-env-tmpdir", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("TMPDIR"); }
    { expect(source).toContain("isolatedEnv"); }
  });
});
