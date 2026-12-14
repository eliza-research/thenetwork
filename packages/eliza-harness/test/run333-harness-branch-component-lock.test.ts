import { describe, expect, test } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readLock } from "../src/checkout.ts";

describe("harness-branch-component-lock", () => {
  test("harness-branch-component-lock", () => {
    const root = mkdtempSync(join(tmpdir(), "lock-")); const write = (patch: Record<string, unknown>) => writeFileSync(join(root, "eliza.lock.json"), JSON.stringify({ remote: "https://github.com/org/repo.git", branch: "develop", commit: "a".repeat(40), ...patch })); write({ branch: "feat/x.lock/y" }); expect(() => readLock(root)).toThrow(/branch/);
    write({ branch: "feat/x.locky" }); expect(readLock(root).branch).toBe("feat/x.locky"); write({ branch: "develop" }); expect(readLock(root).branch).toBe("develop");
  });
});
