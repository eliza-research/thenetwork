import { describe, expect, test } from "vitest";
import { checkout } from "../src/checkout.ts";

describe("harness-checkout-dir-tilde-user", () => {
  test("harness-checkout-dir-tilde-user", () => {
    const prev = process.env.NETWORK_ELIZA_DIR;
    process.env.NETWORK_ELIZA_DIR = "~root/eliza";
    try { expect(() => checkout()).toThrow(/~user/); } finally { if (prev === undefined) delete process.env.NETWORK_ELIZA_DIR; else process.env.NETWORK_ELIZA_DIR = prev; }
  });
});
