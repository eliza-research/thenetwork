import { describe, expect, test } from "vitest";
import { checkout } from "../src/checkout.ts";

describe("harness-source-local-spaces", () => {
  test("harness-source-local-spaces", () => {
    const prevDir = process.env.NETWORK_ELIZA_DIR; const prevSource = process.env.NETWORK_ELIZA_SOURCE; process.env.NETWORK_ELIZA_DIR = "/tmp/run337-eliza"; process.env.NETWORK_ELIZA_SOURCE = "/tmp/my eliza checkout"; try { expect(checkout().remote).toBe("/tmp/my eliza checkout"); } finally { if (prevDir === undefined) delete process.env.NETWORK_ELIZA_DIR; else process.env.NETWORK_ELIZA_DIR = prevDir; if (prevSource === undefined) delete process.env.NETWORK_ELIZA_SOURCE; else process.env.NETWORK_ELIZA_SOURCE = prevSource; }
    process.env.NETWORK_ELIZA_DIR = "/tmp/run337-eliza"; process.env.NETWORK_ELIZA_SOURCE = "https://github.com/example/eliza.git"; try { expect(checkout().remote).toContain("github.com"); } finally { delete process.env.NETWORK_ELIZA_DIR; delete process.env.NETWORK_ELIZA_SOURCE; }
    process.env.NETWORK_ELIZA_DIR = "/tmp/run337-eliza"; process.env.NETWORK_ELIZA_SOURCE = "my checkout/eliza"; try { expect(checkout().remote).toBe("my checkout/eliza"); } finally { delete process.env.NETWORK_ELIZA_DIR; delete process.env.NETWORK_ELIZA_SOURCE; } process.env.NETWORK_ELIZA_DIR = "/tmp/run337-eliza"; process.env.NETWORK_ELIZA_SOURCE = "~/my checkout"; try { expect(checkout().remote).not.toContain("~"); expect(checkout().remote).toContain("my checkout"); } finally { delete process.env.NETWORK_ELIZA_DIR; delete process.env.NETWORK_ELIZA_SOURCE; }
  });
});
