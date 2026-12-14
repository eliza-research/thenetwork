import { describe, expect, test } from "vitest";
import { checkout } from "../src/checkout.ts"; import { join } from "node:path";

describe("harness-checkout-root-inside-repo", () => {
  test("harness-checkout-root-inside-repo", async () => {
    const repo = new URL("../../..", import.meta.url).pathname.replace(/\/$/, "");
    process.env.NETWORK_ELIZA_DIR = join(repo, "eliza-inside");
    expect(() => checkout()).toThrow(/outside the repo/);
    process.env.NETWORK_ELIZA_DIR = join(repo, ".eliza");
    expect(() => checkout()).toThrow(/outside the repo/);
    delete process.env.NETWORK_ELIZA_DIR;
    expect(checkout().root).not.toContain(repo);
  });
});
