import { describe, expect, test } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readLock } from "../src/checkout.ts";

describe("harness-readlock-branch-dot-component", () => {
  test("harness-readlock-branch-dot-component", () => {
    const dir = mkdtempSync(join(tmpdir(), "lock-")); const write = (branch: string) => writeFileSync(join(dir, "eliza.lock.json"), JSON.stringify({ remote: "https://github.com/example/eliza.git", branch, commit: "a".repeat(40) }));
    for (const bad of ["/develop", ".develop", "release/.hidden", "@"]) { write(bad); expect(() => readLock(dir)).toThrow(/branch/); }
    write("develop"); expect(readLock(dir).branch).toBe("develop"); write("release/1.2"); expect(readLock(dir).branch).toBe("release/1.2");
  });
});
