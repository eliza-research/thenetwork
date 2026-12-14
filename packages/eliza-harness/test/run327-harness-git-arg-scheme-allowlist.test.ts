import { describe, expect, test } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readLock } from "../src/checkout.ts";

describe("harness-git-arg-scheme-allowlist", () => {
  test("harness-git-arg-scheme-allowlist", () => {
    const dir = mkdtempSync(join(tmpdir(), "lock-")); const write = (remote: string) => writeFileSync(join(dir, "eliza.lock.json"), JSON.stringify({ remote, branch: "develop", commit: "a".repeat(40) }));
    write("ftp://example.com/eliza.git"); expect(() => readLock(dir)).toThrow(/remote/); write("file:///tmp/eliza.git"); expect(() => readLock(dir)).toThrow(/remote/);
    write("ssh://git@github.com/example/eliza.git"); expect(readLock(dir).remote).toContain("github.com"); write("git@github.com:example/eliza.git"); expect(readLock(dir).remote).toContain("github.com");
  });
});
