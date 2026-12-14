import { describe, expect, test } from "vitest";
import { checkout } from "../src/checkout.ts";

describe("harness-checkout-dir-control-chars", () => {
  test("harness-checkout-dir-control-chars", () => {
    process.env.NETWORK_ELIZA_DIR = "/tmp/eliza\nprobe"; expect(() => checkout()).toThrow(/NETWORK_ELIZA_DIR/); delete process.env.NETWORK_ELIZA_DIR;
    process.env.NETWORK_ELIZA_DIR = "/tmp/eliza-probe"; expect(checkout().root).toBe("/tmp/eliza-probe"); delete process.env.NETWORK_ELIZA_DIR;
  });
});
