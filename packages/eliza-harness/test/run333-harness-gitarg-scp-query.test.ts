import { describe, expect, test } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readLock } from "../src/checkout.ts";

describe("harness-gitarg-scp-query", () => {
  test("harness-gitarg-scp-query", () => {
    const root = mkdtempSync(join(tmpdir(), "lock-")); const write = (patch: Record<string, unknown>) => writeFileSync(join(root, "eliza.lock.json"), JSON.stringify({ remote: "https://github.com/org/repo.git", branch: "develop", commit: "a".repeat(40), ...patch })); write({ remote: "git@github.com:org/repo.git?x=1" }); expect(() => readLock(root)).toThrow(/remote/); write({ remote: "git@github.com:org/repo.git#frag" }); expect(() => readLock(root)).toThrow(/remote/);
    write({ remote: "git@github.com:org/repo.git" }); expect(readLock(root).remote).toBe("git@github.com:org/repo.git");
  });
});
