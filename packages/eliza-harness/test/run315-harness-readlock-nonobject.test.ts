import { describe, expect, test } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readLock } from "../src/checkout.ts";

describe("harness-readlock-nonobject", () => {
  test("harness-readlock-nonobject", () => {
    const dir = mkdtempSync(join(tmpdir(), "lock-"));
    writeFileSync(join(dir, "eliza.lock.json"), "null");
    expect(() => readLock(dir)).toThrow(/lock must be a JSON object/);
  });
});
