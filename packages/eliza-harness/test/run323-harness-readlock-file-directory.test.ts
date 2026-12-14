import { describe, expect, test } from "vitest";
import { mkdtempSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readLock } from "../src/checkout.ts";

describe("harness-readlock-file-directory", () => {
  test("harness-readlock-file-directory", () => {
    const dir = mkdtempSync(join(tmpdir(), "lock-"));
    mkdirSync(join(dir, "eliza.lock.json"));
    expect(() => readLock(dir)).toThrow(/cannot read lock file/);
    expect(() => readLock(join(dir, "missing"))).toThrow(/cannot read lock file/);
  });
});
