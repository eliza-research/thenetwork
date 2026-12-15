import { describe, expect, test } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { readLock } from "../src/checkout.ts";

describe("harness-readlock-branch-ref-format", () => {
  test("harness-readlock-branch-ref-format", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "lock-")); try { for (const branch of ["develop:refs/heads/evil", "a..b", "a@{1}", "a//b", "a/", "@"]) { writeFileSync(path.join(dir, "eliza.lock.json"), JSON.stringify({ remote: "https://example.com/r.git", branch, commit: "a".repeat(40) })); expect(() => readLock(dir)).toThrow(/ref name/); } } finally { rmSync(dir, { recursive: true, force: true }); }
    const dir2 = mkdtempSync(path.join(tmpdir(), "lock-")); try { writeFileSync(path.join(dir2, "eliza.lock.json"), JSON.stringify({ remote: "https://example.com/r.git", branch: "develop", commit: "a".repeat(40) })); expect(readLock(dir2).branch).toBe("develop"); } finally { rmSync(dir2, { recursive: true, force: true }); }
    const dir3 = mkdtempSync(path.join(tmpdir(), "lock-")); try { for (const branch of ["release.lock", ".hidden", "a/.hidden", "a/b.lock"]) { writeFileSync(path.join(dir3, "eliza.lock.json"), JSON.stringify({ remote: "https://example.com/r.git", branch, commit: "a".repeat(40) })); expect(() => readLock(dir3)).toThrow(/ref name/); } } finally { rmSync(dir3, { recursive: true, force: true }); }
  });
});
