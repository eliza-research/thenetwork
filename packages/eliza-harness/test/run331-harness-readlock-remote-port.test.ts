import { describe, expect, test } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readLock } from "../src/checkout.ts";

describe("harness-readlock-remote-port", () => {
  test("harness-readlock-remote-port", () => {
    const root = mkdtempSync(join(tmpdir(), "lockport-")); const write = (remote: string) => writeFileSync(join(root, "eliza.lock.json"), JSON.stringify({ remote, branch: "develop", commit: "a".repeat(40) })); write("https://github.com:0/org/repo.git"); expect(() => readLock(root)).toThrow(/remote/); write("https://github.com:99999/org/repo.git"); expect(() => readLock(root)).toThrow(/remote/);
    write("ssh://git@github.com:22/org/repo.git"); expect(readLock(root).remote).toBe("ssh://git@github.com:22/org/repo.git");
  });
});
