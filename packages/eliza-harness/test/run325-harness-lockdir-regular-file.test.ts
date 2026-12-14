import { describe, expect, test } from "vitest";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepare } from "../src/checkout.ts";

describe("harness-lockdir-regular-file", () => {
  test("harness-lockdir-regular-file", async () => {
    const parent = mkdtempSync(join(tmpdir(), "lockfile-"));
    const root = join(parent, "eliza");
    writeFileSync(`${root}.building`, "keep me");
    const prevDir = process.env.NETWORK_ELIZA_DIR; const prevSource = process.env.NETWORK_ELIZA_SOURCE;
    process.env.NETWORK_ELIZA_DIR = root; process.env.NETWORK_ELIZA_SOURCE = join(parent, "missing-source");
    try { await expect(prepare()).rejects.toThrow(/building lock is not a directory/); } finally { if (prevDir === undefined) delete process.env.NETWORK_ELIZA_DIR; else process.env.NETWORK_ELIZA_DIR = prevDir; if (prevSource === undefined) delete process.env.NETWORK_ELIZA_SOURCE; else process.env.NETWORK_ELIZA_SOURCE = prevSource; }
    expect(existsSync(`${root}.building`)).toBe(true);
  });
});
