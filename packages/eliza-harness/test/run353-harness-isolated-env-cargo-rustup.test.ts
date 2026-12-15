import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-cargo-rustup", () => {
  test("harness-isolated-env-cargo-rustup", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("CARGO_HOME"); }
    { expect(source).toContain("isolatedEnv"); }
  });
});
