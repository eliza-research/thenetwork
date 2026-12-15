import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-checkout-source-missing-local", () => {
  test("harness-checkout-source-missing-local", () => {
    const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("local source ${remote} does not exist");
    expect(source).toContain("NETWORK_ELIZA_SOURCE");
    expect(source).toContain("localSource");
  });
});
