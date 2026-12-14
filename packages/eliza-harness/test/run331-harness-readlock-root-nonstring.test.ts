import { describe, expect, test } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readLock } from "../src/checkout.ts";

describe("harness-readlock-root-nonstring", () => {
  test("harness-readlock-root-nonstring", () => {
    const root = mkdtempSync(join(tmpdir(), "lockroot-")); writeFileSync(join(root, "eliza.lock.json"), JSON.stringify({ remote: "https://github.com/org/repo.git", branch: "develop", commit: "a".repeat(40) })); expect(() => readLock(null as never)).toThrow(/repo root/); expect(() => readLock([root] as never)).toThrow(/repo root/);
    expect(readLock(root).branch).toBe("develop");
  });
});
