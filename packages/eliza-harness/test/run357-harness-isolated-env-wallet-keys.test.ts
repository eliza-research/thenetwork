import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-wallet-keys", () => {
  test("harness-isolated-env-wallet-keys", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("MNEMONIC"); }
    { expect(source).toContain("isolatedEnv"); }
  });
});
