import { describe, expect, test } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readLock } from "../src/checkout.ts";

describe("harness-readlock-remote-scp-no-user", () => {
  test("harness-readlock-remote-scp-no-user", () => {
    const root = mkdtempSync(join(tmpdir(), "lock-")); const write = (remote: string) => writeFileSync(join(root, "eliza.lock.json"), JSON.stringify({ remote, branch: "develop", commit: "a".repeat(40) })); write("github.com:example/eliza.git"); expect(() => readLock(root)).toThrow(/remote/);
    write("git@github.com:example/eliza.git"); expect(readLock(root).remote).toContain("git@github.com"); write("https://github.com/example/eliza.git"); expect(readLock(root).remote).toContain("https://");
    write("my_host:repo.git"); expect(() => readLock(root)).toThrow(/remote/); write("github.com:/path"); expect(() => readLock(root)).toThrow(/remote/); write("git@my_host:repo.git"); expect(readLock(root).remote).toContain("git@my_host");
  });
});
