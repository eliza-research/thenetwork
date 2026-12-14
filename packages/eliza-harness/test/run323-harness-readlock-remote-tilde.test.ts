import { describe, expect, test } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { readLock } from "../src/checkout.ts";

describe("harness-readlock-remote-tilde", () => {
  test("harness-readlock-remote-tilde", () => {
    const dir = mkdtempSync(join(tmpdir(), "lock-"));
    const write = (remote: string) => writeFileSync(join(dir, "eliza.lock.json"), JSON.stringify({ remote, branch: "develop", commit: "a".repeat(40) }));
    write("~/eliza.git");
    expect(readLock(dir).remote).toBe(join(homedir(), "eliza.git"));
    write("https://example.com/eliza.git");
    expect(readLock(dir).remote).toBe("https://example.com/eliza.git");
  });
});
