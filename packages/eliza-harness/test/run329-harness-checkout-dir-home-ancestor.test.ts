import { describe, expect, test } from "vitest";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { checkout } from "../src/checkout.ts";

describe("harness-checkout-dir-home-ancestor", () => {
  test("harness-checkout-dir-home-ancestor", () => {
    process.env.NETWORK_ELIZA_DIR = dirname(homedir()); expect(() => checkout()).toThrow(/NETWORK_ELIZA_DIR/);
    process.env.NETWORK_ELIZA_DIR = join(tmpdir(), "run329-eliza-root"); expect(checkout().root).toBe(join(tmpdir(), "run329-eliza-root")); delete process.env.NETWORK_ELIZA_DIR;
  });
});
