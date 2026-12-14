import { describe, expect, test } from "vitest";
import { checkout } from "../src/checkout.ts"; import os from "node:os";

describe("harness-checkout-root-home", () => {
  test("harness-checkout-root-home", async () => {
    process.env.NETWORK_ELIZA_DIR = os.homedir();
    expect(() => checkout()).toThrow(/dedicated checkout/);
    process.env.NETWORK_ELIZA_DIR = "/";
    expect(() => checkout()).toThrow(/dedicated checkout/);
    delete process.env.NETWORK_ELIZA_DIR;
    expect(checkout().root).not.toBe(os.homedir());
  });
});
