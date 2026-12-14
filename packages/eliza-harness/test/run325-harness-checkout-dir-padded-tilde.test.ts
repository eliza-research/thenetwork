import { describe, expect, test } from "vitest";
import { homedir } from "node:os";
import { checkout } from "../src/checkout.ts";

describe("harness-checkout-dir-padded-tilde", () => {
  test("harness-checkout-dir-padded-tilde", () => {
    const prev = process.env.NETWORK_ELIZA_DIR;
    process.env.NETWORK_ELIZA_DIR = "  /tmp/run325-eliza  ";
    expect(checkout().root).toBe("/tmp/run325-eliza");
    process.env.NETWORK_ELIZA_DIR = "~";
    expect(checkout().root).toBe(homedir());
    if (prev === undefined) delete process.env.NETWORK_ELIZA_DIR; else process.env.NETWORK_ELIZA_DIR = prev;
  });
});
