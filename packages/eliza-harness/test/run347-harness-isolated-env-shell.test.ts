import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-shell", () => {
  test("harness-isolated-env-shell", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("COMSPEC"); }
    { expect(source).toContain("isolatedEnv"); }
  });
});
