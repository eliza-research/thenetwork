import { describe, expect, test } from "vitest";
import { checkout } from "../src/checkout.ts"; import os from "node:os"; import { join } from "node:path";

describe("harness-checkout-dir-tilde", () => {
  test("harness-checkout-dir-tilde", async () => {
    process.env.NETWORK_ELIZA_DIR = "~/eliza-tilde-check";
    expect(checkout().root).toBe(join(os.homedir(), "eliza-tilde-check"));
    delete process.env.NETWORK_ELIZA_DIR;
  });
});
