import { describe, expect, test } from "vitest";
import { mkdtempSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkout } from "../src/checkout.ts";

describe("harness-checkout-symlink-repo", () => {
  test("harness-checkout-symlink-repo", () => {
    const repo = new URL("../../..", import.meta.url).pathname.replace(/\/$/, "");
    const link = join(mkdtempSync(join(tmpdir(), "rootlink-")), "eliza");
    symlinkSync(repo, link, "dir");
    const prev = process.env.NETWORK_ELIZA_DIR;
    process.env.NETWORK_ELIZA_DIR = link;
    try { expect(() => checkout()).toThrow(/outside the repo/); } finally { if (prev === undefined) delete process.env.NETWORK_ELIZA_DIR; else process.env.NETWORK_ELIZA_DIR = prev; }
  });
});
