import { describe, expect, test } from "vitest";
import { checkout } from "../src/checkout.ts";

describe("harness-checkout-blank-dir", () => {
  test("harness-checkout-blank-dir", () => {
    const prev = process.env.NETWORK_ELIZA_DIR;
    process.env.NETWORK_ELIZA_DIR = "   ";
    try { expect(checkout().root).toContain(".cache"); } finally { if (prev === undefined) delete process.env.NETWORK_ELIZA_DIR; else process.env.NETWORK_ELIZA_DIR = prev; }
  });
});
