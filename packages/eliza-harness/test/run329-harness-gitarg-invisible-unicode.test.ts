import { describe, expect, test } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readLock } from "../src/checkout.ts";

describe("harness-gitarg-invisible-unicode", () => {
  test("harness-gitarg-invisible-unicode", () => {
    const dir = mkdtempSync(join(tmpdir(), "lock-")); const write = (lock: object) => writeFileSync(join(dir, "eliza.lock.json"), JSON.stringify(lock)); const valid = { remote: "https://github.com/example/eliza.git", branch: "develop", commit: "a".repeat(40) };
    write({ ...valid, remote: "https://github.com/example/eliza.git\u200b" }); expect(() => readLock(dir)).toThrow(/Invalid/);
    write({ ...valid, branch: "dev\u202eelop" }); expect(() => readLock(dir)).toThrow(/Invalid/); write(valid); expect(readLock(dir).remote).toBe(valid.remote);
  });
});
