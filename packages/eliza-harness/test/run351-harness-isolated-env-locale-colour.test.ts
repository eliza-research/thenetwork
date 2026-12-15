import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-locale-colour", () => {
  test("harness-isolated-env-locale-colour", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("LC_ALL"); }
    { expect(source).toContain("isolatedEnv"); }
  });
});
