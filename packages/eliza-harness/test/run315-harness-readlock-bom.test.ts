import { describe, expect, test } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readLock } from "../src/checkout.ts";

describe("harness-readlock-bom", () => {
  test("harness-readlock-bom", () => {
    const dir = mkdtempSync(join(tmpdir(), "lock-"));
    writeFileSync(join(dir, "eliza.lock.json"), "\uFEFF" + JSON.stringify({ remote: "https://example.com/eliza.git", branch: "develop", commit: "a".repeat(40) }));
    expect(readLock(dir).branch).toBe("develop");
  });
});
