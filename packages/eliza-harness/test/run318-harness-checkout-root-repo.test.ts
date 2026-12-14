import { describe, expect, test } from "vitest";
import { checkout } from "../src/checkout.ts";

describe("harness-checkout-root-repo", () => {
  test("harness-checkout-root-repo", () => {
    delete process.env.NETWORK_ELIZA_DIR;
    process.env.NETWORK_ELIZA_DIR = checkout().repo;
    expect(() => checkout()).toThrow(/NETWORK_ELIZA_DIR/);
    process.env.NETWORK_ELIZA_DIR = "/tmp/run318-eliza";
    expect(checkout().root).toBe("/tmp/run318-eliza");
    delete process.env.NETWORK_ELIZA_DIR;
  });
});
