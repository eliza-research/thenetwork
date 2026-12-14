import { describe, expect, test } from "vitest";
import { homedir } from "node:os";
import { checkout } from "../src/checkout.ts";

describe("harness-source-tilde-user", () => {
  test("harness-source-tilde-user", () => {
    const prev = process.env.NETWORK_ELIZA_SOURCE;
    process.env.NETWORK_ELIZA_SOURCE = "~";
    expect(checkout().remote).toBe(homedir());
    process.env.NETWORK_ELIZA_SOURCE = "~other/eliza";
    expect(() => checkout()).toThrow(/NETWORK_ELIZA_SOURCE/);
    if (prev === undefined) delete process.env.NETWORK_ELIZA_SOURCE; else process.env.NETWORK_ELIZA_SOURCE = prev;
  });
});
