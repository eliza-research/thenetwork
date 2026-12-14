import { describe, expect, test } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readLock } from "../src/checkout.ts";

describe("harness-readlock-ext-transport", () => {
  test("harness-readlock-ext-transport", () => {
    const dir = mkdtempSync(join(tmpdir(), "lock-"));
    writeFileSync(join(dir, "eliza.lock.json"), JSON.stringify({ remote: "ext::id", branch: "develop", commit: "a".repeat(40) }));
    expect(() => readLock(dir)).toThrow(/remote/);
  });
});
