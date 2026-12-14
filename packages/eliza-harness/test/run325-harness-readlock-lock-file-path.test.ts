import { describe, expect, test } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readLock } from "../src/checkout.ts";

describe("harness-readlock-lock-file-path", () => {
  test("harness-readlock-lock-file-path", () => {
    const dir = mkdtempSync(join(tmpdir(), "lock-"));
    writeFileSync(join(dir, "eliza.lock.json"), JSON.stringify({ remote: "https://github.com/example/eliza.git", branch: "develop", commit: "a".repeat(40) }));
    expect(readLock(join(dir, "eliza.lock.json")).branch).toBe("develop");
    expect(readLock(dir).branch).toBe("develop");
    expect(readLock(` ${dir} `).branch).toBe("develop");
  });
});
