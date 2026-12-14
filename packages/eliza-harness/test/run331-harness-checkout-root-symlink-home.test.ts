import { describe, expect, test } from "vitest";
import { mkdtempSync, symlinkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { checkout } from "../src/checkout.ts";

describe("harness-checkout-root-symlink-home", () => {
  test("harness-checkout-root-symlink-home", () => {
    const parent = mkdtempSync(join(tmpdir(), "rootlink-")); const link = join(parent, "eliza"); symlinkSync(homedir(), link, "dir"); process.env.NETWORK_ELIZA_DIR = link; expect(() => checkout()).toThrow(/NETWORK_ELIZA_DIR/);
    process.env.NETWORK_ELIZA_DIR = join(parent, "checkout"); expect(checkout().root).toBe(join(parent, "checkout")); delete process.env.NETWORK_ELIZA_DIR;
  });
});
