import { describe, expect, test } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readLock } from "../src/checkout.ts";

describe("harness-readlock-branch-plus", () => {
  test("harness-readlock-branch-plus", () => {
    const root = mkdtempSync(join(tmpdir(), "lockplus-")); const write = (branch: string) => writeFileSync(join(root, "eliza.lock.json"), JSON.stringify({ remote: "https://github.com/org/repo.git", branch, commit: "a".repeat(40) })); write("+develop"); expect(() => readLock(root)).toThrow(/branch/);
    write("develop"); expect(readLock(root).branch).toBe("develop");
  });
});
