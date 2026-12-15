import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-mobile-toolchains", () => {
  test("harness-isolated-env-mobile-toolchains", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("ANDROID_SDK_ROOT"); }
    { expect(source).toContain("isolatedEnv"); }
  });
});
