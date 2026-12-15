import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-rustflags", () => {
  test("harness-isolated-env-rustflags", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("RUSTFLAGS"); }
    { expect(source).toContain("isolatedEnv"); }
  });
});
