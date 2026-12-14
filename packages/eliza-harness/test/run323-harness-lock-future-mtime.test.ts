import { describe, expect, test } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepare } from "../src/checkout.ts";

describe("harness-lock-future-mtime", () => {
  test("harness-lock-future-mtime", () => {
    const parent = mkdtempSync(join(tmpdir(), "lockfuture-"));
    const root = join(parent, "eliza");
    const lockDir = `${root}.building`;
    mkdirSync(lockDir, { recursive: true });
    writeFileSync(join(lockDir, "owner.json"), JSON.stringify({ pid: 2147483646, token: "stale", startedAt: 0 }));
    const future = new Date(Date.now() + 3600_000);
    utimesSync(lockDir, future, future);
    const prevDir = process.env.NETWORK_ELIZA_DIR;
    const prevSource = process.env.NETWORK_ELIZA_SOURCE;
    process.env.NETWORK_ELIZA_DIR = root;
    process.env.NETWORK_ELIZA_SOURCE = join(parent, "missing-source");
    try { await expect(prepare()).rejects.toThrow(/Command failed/); } finally { if (prevDir === undefined) delete process.env.NETWORK_ELIZA_DIR; else process.env.NETWORK_ELIZA_DIR = prevDir; if (prevSource === undefined) delete process.env.NETWORK_ELIZA_SOURCE; else process.env.NETWORK_ELIZA_SOURCE = prevSource; }
    expect(existsSync(lockDir)).toBe(false);
  });
});
