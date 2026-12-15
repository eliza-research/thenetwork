import { describe, expect, test } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { readLock } from "../src/checkout.ts";

describe("harness-readlock-branch-leading-slash", () => {
  test("harness-readlock-branch-leading-slash", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "lock-")); try { writeFileSync(path.join(dir, "eliza.lock.json"), JSON.stringify({ remote: "https://example.com/repo.git", branch: "/develop", commit: "a".repeat(40) })); expect(() => readLock(dir)).toThrow(/git ref name/); } finally { rmSync(dir, { recursive: true, force: true }); }
    const dir2 = mkdtempSync(path.join(tmpdir(), "lock-")); try { writeFileSync(path.join(dir2, "eliza.lock.json"), JSON.stringify({ remote: "https://example.com/repo.git", branch: "develop", commit: "a".repeat(40) })); expect(readLock(dir2).branch).toBe("develop"); } finally { rmSync(dir2, { recursive: true, force: true }); }
  });
});
