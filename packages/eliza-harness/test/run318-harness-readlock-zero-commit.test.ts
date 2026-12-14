import { describe, expect, test } from "vitest";
import { readLock } from "../src/checkout.ts"; import { mkdtempSync, writeFileSync } from "node:fs"; import { tmpdir } from "node:os"; import { join } from "node:path";

describe("harness-readlock-zero-commit", () => {
  test("harness-readlock-zero-commit", () => {
    const dir = mkdtempSync(join(tmpdir(), "lock-"));
    const write = (commit: string) => writeFileSync(join(dir, "eliza.lock.json"), JSON.stringify({ remote: "https://github.com/example/eliza.git", branch: "develop", commit }));
    write("0".repeat(40)); expect(() => readLock(dir)).toThrow(/commit/);
    write("a".repeat(40)); expect(readLock(dir).commit).toBe("a".repeat(40));
  });
});
