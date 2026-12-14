import { describe, expect, test } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { readLock } from "../src/checkout.ts";

describe("harness-readlock-nonregular-file", () => {
  test("harness-readlock-nonregular-file", () => {
    const dir = mkdtempSync(join(tmpdir(), "lock-")); spawnSync("mkfifo", [join(dir, "eliza.lock.json")]);
    expect(() => readLock(dir)).toThrow(/regular file/);
    const good = mkdtempSync(join(tmpdir(), "lock-")); writeFileSync(join(good, "eliza.lock.json"), JSON.stringify({ remote: "https://github.com/example/eliza.git", branch: "develop", commit: "a".repeat(40) })); expect(readLock(good).branch).toBe("develop");
  });
});
