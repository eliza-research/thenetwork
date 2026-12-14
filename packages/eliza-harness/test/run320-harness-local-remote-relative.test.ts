import { describe, expect, test } from "vitest";
import { checkout } from "../src/checkout.ts"; import { join, resolve } from "node:path";

describe("harness-local-remote-relative", () => {
  test("harness-local-remote-relative", async () => {
    const repo = new URL("../../..", import.meta.url).pathname.replace(/\/$/, "");
    process.env.NETWORK_ELIZA_SOURCE = "../eliza-src";
    expect(checkout().remote).toBe(resolve(repo, "../eliza-src"));
    process.env.NETWORK_ELIZA_SOURCE = "https://github.com/example/eliza.git";
    expect(checkout().remote).toBe("https://github.com/example/eliza.git");
    delete process.env.NETWORK_ELIZA_SOURCE;
  });
});
