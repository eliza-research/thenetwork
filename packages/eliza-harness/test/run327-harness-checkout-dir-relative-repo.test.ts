import { describe, expect, test } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkout } from "../src/checkout.ts";

describe("harness-checkout-dir-relative-repo", () => {
  test("harness-checkout-dir-relative-repo", () => {
    const cwd = process.cwd(); const elsewhere = mkdtempSync(join(tmpdir(), "cwd-")); process.env.NETWORK_ELIZA_DIR = "relative-eliza-probe"; process.chdir(elsewhere);
    try { const at = checkout(); expect(at.root).toBe(join(at.repo, "relative-eliza-probe")); } finally { process.chdir(cwd); delete process.env.NETWORK_ELIZA_DIR; }
  });
});
