import { describe, expect, test } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readLock } from "../src/checkout.ts";

describe("harness-readlock-remote-scp-empty-path", () => {
  test("harness-readlock-remote-scp-empty-path", () => {
    const dir = mkdtempSync(join(tmpdir(), "lock-")); const write = (lock: object) => writeFileSync(join(dir, "eliza.lock.json"), JSON.stringify(lock)); const valid = { remote: "https://github.com/example/eliza.git", branch: "develop", commit: "a".repeat(40) };
    write({ ...valid, remote: "git@github.com:" }); expect(() => readLock(dir)).toThrow(/repository path/);
    write({ ...valid, remote: "git@github.com" }); expect(() => readLock(dir)).toThrow(/repository path/);
    write({ ...valid, remote: "git@github.com:example/eliza.git" }); expect(readLock(dir).remote).toBe("git@github.com:example/eliza.git");
  });
});
