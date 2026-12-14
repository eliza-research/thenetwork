import { describe, expect, test } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readLock } from "../src/checkout.ts";

describe("harness-gitarg-c1-controls", () => {
  test("harness-gitarg-c1-controls", () => {
    const root = mkdtempSync(join(tmpdir(), "lockc1-")); const write = (remote: string) => writeFileSync(join(root, "eliza.lock.json"), JSON.stringify({ remote, branch: "develop", commit: "a".repeat(40) })); write("https://github.com/org/repo\u0081.git"); expect(() => readLock(root)).toThrow(/remote/);
    write("https://github.com/org/repo.git"); expect(readLock(root).remote).toBe("https://github.com/org/repo.git");
  });
});
