import { describe, expect, test } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { readLock } from "../src/checkout.ts";

describe("harness-readlock-oversized", () => {
  test("harness-readlock-oversized", () => {
    { const dir = mkdtempSync(path.join(tmpdir(), "lock-")); try { writeFileSync(path.join(dir, "eliza.lock.json"), JSON.stringify({ remote: "https://example.com/repo.git", branch: "develop", commit: "a".repeat(40), pad: "x".repeat(70_000) })); expect(() => readLock(dir)).toThrow(/too large/); } finally { rmSync(dir, { recursive: true, force: true }); } }
    { const dir = mkdtempSync(path.join(tmpdir(), "lock-")); try { writeFileSync(path.join(dir, "eliza.lock.json"), JSON.stringify({ remote: "https://example.com/repo.git", branch: "develop", commit: "a".repeat(40) })); expect(readLock(dir).branch).toBe("develop"); } finally { rmSync(dir, { recursive: true, force: true }); } }
  });
});
