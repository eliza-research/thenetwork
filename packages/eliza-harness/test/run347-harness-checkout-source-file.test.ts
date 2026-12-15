import { describe, expect, test } from "vitest";
import { checkout } from "../src/checkout.ts";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

describe("harness-checkout-source-file", () => {
  test("harness-checkout-source-file", () => {
    { const dir = mkdtempSync(join(tmpdir(), "harness-src-")); const file = join(dir, "file"); writeFileSync(file, "x"); process.env.NETWORK_ELIZA_SOURCE = file; try { expect(() => checkout()).toThrow(/not a directory/); } finally { delete process.env.NETWORK_ELIZA_SOURCE; } }
    { const dir = mkdtempSync(join(tmpdir(), "harness-src-")); const file = join(dir, "file"); writeFileSync(file, "x"); process.env.NETWORK_ELIZA_SOURCE = "file://" + file; try { expect(() => checkout()).toThrow(/not a directory/); } finally { delete process.env.NETWORK_ELIZA_SOURCE; } }
    { delete process.env.NETWORK_ELIZA_SOURCE; expect(checkout().commit).toMatch(/^[0-9a-f]{40}$/); }
  });
});
