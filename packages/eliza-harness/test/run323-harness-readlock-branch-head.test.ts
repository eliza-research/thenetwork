import { describe, expect, test } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readLock } from "../src/checkout.ts";

describe("harness-readlock-branch-head", () => {
  test("harness-readlock-branch-head", () => {
    const dir = mkdtempSync(join(tmpdir(), "lock-"));
    const write = (branch: string) => writeFileSync(join(dir, "eliza.lock.json"), JSON.stringify({ remote: "https://example.com/eliza.git", branch, commit: "a".repeat(40) }));
    write("HEAD");
    expect(() => readLock(dir)).toThrow(/HEAD/);
    write("develop");
    expect(readLock(dir).branch).toBe("develop");
  });
});
