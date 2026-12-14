import { describe, expect, test } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readLock } from "../src/checkout.ts";

describe("harness-readlock-remote-tilde-user", () => {
  test("harness-readlock-remote-tilde-user", () => {
    const dir = mkdtempSync(join(tmpdir(), "lock-")); const write = (remote: string) => writeFileSync(join(dir, "eliza.lock.json"), JSON.stringify({ remote, branch: "develop", commit: "a".repeat(40) }));
    write("~alice/eliza.git"); expect(() => readLock(dir)).toThrow(/tilde-user/);
    write("~/eliza.git"); expect(readLock(dir).remote).toContain("eliza.git");
  });
});
