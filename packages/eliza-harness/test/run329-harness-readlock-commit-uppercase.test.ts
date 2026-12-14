import { describe, expect, test } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readLock } from "../src/checkout.ts";

describe("harness-readlock-commit-uppercase", () => {
  test("harness-readlock-commit-uppercase", () => {
    const dir = mkdtempSync(join(tmpdir(), "lock-")); const write = (lock: object) => writeFileSync(join(dir, "eliza.lock.json"), JSON.stringify(lock)); const valid = { remote: "https://github.com/example/eliza.git", branch: "develop", commit: "a".repeat(40) };
    write({ ...valid, commit: "A".repeat(40) }); expect(readLock(dir).commit).toBe("a".repeat(40));
    write(valid); expect(readLock(dir).commit).toBe("a".repeat(40)); write({ ...valid, commit: "xyz" }); expect(() => readLock(dir)).toThrow(/commit/);
  });
});
