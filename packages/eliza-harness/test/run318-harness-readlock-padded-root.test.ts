import { describe, expect, test } from "vitest";
import { readLock } from "../src/checkout.ts"; import { mkdtempSync, writeFileSync } from "node:fs"; import { tmpdir } from "node:os"; import { join } from "node:path";

describe("harness-readlock-padded-root", () => {
  test("harness-readlock-padded-root", () => {
    const dir = mkdtempSync(join(tmpdir(), "lock-"));
    writeFileSync(join(dir, "eliza.lock.json"), JSON.stringify({ remote: "https://github.com/example/eliza.git", branch: "develop", commit: "a".repeat(40) }));
    expect(readLock(` ${dir} `).branch).toBe("develop");
    expect(readLock(dir).branch).toBe("develop");
  });
});
