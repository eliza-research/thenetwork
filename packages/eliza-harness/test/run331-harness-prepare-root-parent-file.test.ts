import { describe, expect, test } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkout, prepare } from "../src/checkout.ts";

describe("harness-prepare-root-parent-file", () => {
  test("harness-prepare-root-parent-file", async () => {
    const parent = mkdtempSync(join(tmpdir(), "rootparent-")); const blocker = join(parent, "blocker"); writeFileSync(blocker, "keep me"); const prevDir = process.env.NETWORK_ELIZA_DIR; const prevSource = process.env.NETWORK_ELIZA_SOURCE; process.env.NETWORK_ELIZA_DIR = join(blocker, "eliza"); process.env.NETWORK_ELIZA_SOURCE = join(parent, "missing-source"); try { await expect(prepare()).rejects.toThrow(/parent is not a directory/); } finally { if (prevDir === undefined) delete process.env.NETWORK_ELIZA_DIR; else process.env.NETWORK_ELIZA_DIR = prevDir; if (prevSource === undefined) delete process.env.NETWORK_ELIZA_SOURCE; else process.env.NETWORK_ELIZA_SOURCE = prevSource; }
    process.env.NETWORK_ELIZA_DIR = join(parent, "eliza"); expect(checkout().root).toBe(join(parent, "eliza")); delete process.env.NETWORK_ELIZA_DIR;
  });
});
