import { describe, expect, test } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readLock } from "../src/checkout.ts";

describe("harness-readlock-branch-refs", () => {
  test("harness-readlock-branch-refs", () => {
    const dir = mkdtempSync(join(tmpdir(), "lock-"));
    const write = (branch: string) => writeFileSync(join(dir, "eliza.lock.json"), JSON.stringify({ remote: "https://github.com/example/eliza.git", branch, commit: "a".repeat(40) }));
    write("refs/heads/develop"); expect(readLock(dir).branch).toBe("develop");
    write("develop"); expect(readLock(dir).branch).toBe("develop");
    write("refs/tags/v1"); expect(() => readLock(dir)).toThrow(/tag/);
    write("refs/heads/"); expect(() => readLock(dir)).toThrow();
  });
});
