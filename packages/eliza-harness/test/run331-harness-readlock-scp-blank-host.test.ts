import { describe, expect, test } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readLock } from "../src/checkout.ts";

describe("harness-readlock-scp-blank-host", () => {
  test("harness-readlock-scp-blank-host", () => {
    const root = mkdtempSync(join(tmpdir(), "lockscp-")); const write = (remote: string) => writeFileSync(join(root, "eliza.lock.json"), JSON.stringify({ remote, branch: "develop", commit: "a".repeat(40) })); write("git@:org/repo.git"); expect(() => readLock(root)).toThrow(/remote/); write("@github.com:org/repo.git"); expect(() => readLock(root)).toThrow(/remote/);
    write("git@github.com:org/repo.git"); expect(readLock(root).remote).toBe("git@github.com:org/repo.git");
  });
});
