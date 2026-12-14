import { describe, expect, test } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readLock } from "../src/checkout.ts";

describe("harness-readlock-duplicate-keys", () => {
  test("harness-readlock-duplicate-keys", () => {
    const dir = mkdtempSync(join(tmpdir(), "lock-"));
    writeFileSync(join(dir, "eliza.lock.json"), `{ "remote": "https://github.com/example/eliza.git", "branch": "develop", "commit": "${"b".repeat(40)}", "commit": "${"a".repeat(40)}" }`); expect(() => readLock(dir)).toThrow(/duplicate/);
    writeFileSync(join(dir, "eliza.lock.json"), JSON.stringify({ remote: "https://github.com/example/eliza.git", branch: "develop", commit: "a".repeat(40) })); expect(readLock(dir).commit).toBe("a".repeat(40));
  });
});
