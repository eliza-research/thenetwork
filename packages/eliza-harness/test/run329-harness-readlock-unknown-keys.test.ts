import { describe, expect, test } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readLock } from "../src/checkout.ts";

describe("harness-readlock-unknown-keys", () => {
  test("harness-readlock-unknown-keys", () => {
    const dir = mkdtempSync(join(tmpdir(), "lock-")); const write = (lock: object) => writeFileSync(join(dir, "eliza.lock.json"), JSON.stringify(lock)); const valid = { remote: "https://github.com/example/eliza.git", branch: "develop", commit: "a".repeat(40) };
    write({ ...valid, remtoe: "https://github.com/example/other.git" }); expect(() => readLock(dir)).toThrow(/unknown lock key/);
    write(valid); expect(readLock(dir).branch).toBe("develop");
  });
});
