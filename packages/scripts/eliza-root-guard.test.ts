import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { checkout } from "./eliza/checkout.ts";

const saved = process.env.NETWORK_ELIZA_DIR;
afterEach(() => {
  if (saved === undefined) delete process.env.NETWORK_ELIZA_DIR;
  else process.env.NETWORK_ELIZA_DIR = saved;
});

describe("eliza checkout root guard", () => {
  it("refuses a root that contains the repo or the home directory", () => {
    for (const dir of ["/", resolve(import.meta.dirname, "../.."), homedir()]) {
      process.env.NETWORK_ELIZA_DIR = dir;
      expect(() => checkout(), dir).toThrow(/dedicated checkout directory/);
    }
  });

  it("keeps a dedicated directory", () => {
    const dir = join(tmpdir(), "eliza-checkout-probe");
    process.env.NETWORK_ELIZA_DIR = dir;
    expect(checkout().root).toBe(dir);
  });
});
