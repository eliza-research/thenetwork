import { describe, expect, test } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readLock } from "../src/checkout.ts";

describe("harness-readlock-scp-port", () => {
  test("harness-readlock-scp-port", () => {
    const dir = mkdtempSync(join(tmpdir(), "lock-"));
    const write = (remote: string) => writeFileSync(join(dir, "eliza.lock.json"), JSON.stringify({ remote, branch: "develop", commit: "a".repeat(40) }));
    write("git@github.com:2222/example/eliza.git"); expect(() => readLock(dir)).toThrow(/port/);
    write("git@github.com:example/eliza.git"); expect(readLock(dir).remote).toContain("example/eliza.git");
  });
});
