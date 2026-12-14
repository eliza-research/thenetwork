import { describe, expect, test } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readLock } from "../src/checkout.ts";

describe("harness-readlock-remote-blank-user", () => {
  test("harness-readlock-remote-blank-user", () => {
    const root = mkdtempSync(join(tmpdir(), "lock-")); const write = (patch: Record<string, unknown>) => writeFileSync(join(root, "eliza.lock.json"), JSON.stringify({ remote: "https://github.com/org/repo.git", branch: "develop", commit: "a".repeat(40), ...patch })); write({ remote: "ssh://@github.com/org/repo.git" }); expect(() => readLock(root)).toThrow(/remote/);
    write({ remote: "ssh://git@github.com/org/repo.git" }); expect(readLock(root).remote).toBe("ssh://git@github.com/org/repo.git");
  });
});
