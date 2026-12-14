import { describe, expect, test } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readLock } from "../src/checkout.ts";

describe("harness-readlock-remote-backslash", () => {
  test("harness-readlock-remote-backslash", () => {
    const dir = mkdtempSync(join(tmpdir(), "lock-")); const write = (remote: string) => writeFileSync(join(dir, "eliza.lock.json"), JSON.stringify({ remote, branch: "develop", commit: "a".repeat(40) }));
    write("https:\\\\github.com\\example\\eliza.git"); expect(() => readLock(dir)).toThrow(/remote/);
    write("https://github.com/example/eliza.git"); expect(readLock(dir).remote).toBe("https://github.com/example/eliza.git");
  });
});
