import { describe, expect, test } from "vitest";
import { readLock } from "../src/checkout.ts"; import { mkdtempSync, writeFileSync } from "node:fs"; import { tmpdir } from "node:os"; import { join } from "node:path";

describe("harness-readlock-branch-ref", () => {
  test("harness-readlock-branch-ref", () => {
    const dir = mkdtempSync(join(tmpdir(), "lock-"));
    const write = (branch: string) => writeFileSync(join(dir, "eliza.lock.json"), JSON.stringify({ remote: "https://github.com/example/eliza.git", branch, commit: "a".repeat(40) }));
    write("a..b"); expect(() => readLock(dir)).toThrow(/branch/);
    write("x.lock"); expect(() => readLock(dir)).toThrow(/branch/);
    write("develop"); expect(readLock(dir).branch).toBe("develop");
  });
});
