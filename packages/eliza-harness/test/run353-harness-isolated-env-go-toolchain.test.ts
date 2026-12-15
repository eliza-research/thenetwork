import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-go-toolchain", () => {
  test("harness-isolated-env-go-toolchain", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("GOPROXY"); }
    { expect(source).toContain("isolatedEnv"); }
  });
});
