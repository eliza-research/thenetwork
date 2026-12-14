import { describe, expect, test } from "vitest";
import { checkout } from "../src/checkout.ts";

describe("harness-checkout-source-scp-empty-path", () => {
  test("harness-checkout-source-scp-empty-path", () => {
    process.env.NETWORK_ELIZA_SOURCE = "git@github.com:"; expect(() => checkout()).toThrow(/NETWORK_ELIZA_SOURCE/);
    process.env.NETWORK_ELIZA_SOURCE = "git@github.com:example/eliza.git"; expect(checkout().remote).toBe("git@github.com:example/eliza.git"); delete process.env.NETWORK_ELIZA_SOURCE;
  });
});
