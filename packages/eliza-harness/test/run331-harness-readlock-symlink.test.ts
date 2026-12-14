import { describe, expect, test } from "vitest";
import { mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readLock } from "../src/checkout.ts";

describe("harness-readlock-symlink", () => {
  test("harness-readlock-symlink", () => {
    const real = mkdtempSync(join(tmpdir(), "lockreal-")); writeFileSync(join(real, "eliza.lock.json"), JSON.stringify({ remote: "https://github.com/org/repo.git", branch: "develop", commit: "a".repeat(40) })); const root = mkdtempSync(join(tmpdir(), "locklink-")); symlinkSync(join(real, "eliza.lock.json"), join(root, "eliza.lock.json")); expect(() => readLock(root)).toThrow(/symlink/);
    expect(readLock(real).branch).toBe("develop");
  });
});
