import { describe, expect, test } from "vitest";
import { checkout } from "../src/checkout.ts";

describe("harness-source-userinfo-query", () => {
  test("harness-source-userinfo-query", () => {
    const prev = process.env.NETWORK_ELIZA_SOURCE;
    try {
      process.env.NETWORK_ELIZA_SOURCE = "https://user:pass@example.com/eliza.git";
      expect(() => checkout()).toThrow(/credentials/);
      process.env.NETWORK_ELIZA_SOURCE = "https://example.com/eliza.git?token=abc";
      expect(() => checkout()).toThrow(/credentials/);
      process.env.NETWORK_ELIZA_SOURCE = "https://example.com/eliza.git";
      expect(checkout().remote).toBe("https://example.com/eliza.git");
    } finally { if (prev === undefined) delete process.env.NETWORK_ELIZA_SOURCE; else process.env.NETWORK_ELIZA_SOURCE = prev; }
  });
});
