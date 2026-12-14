import { describe, expect, test } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readLock } from "../src/checkout.ts";

describe("harness-readlock-remote-spaces", () => {
  test("harness-readlock-remote-spaces", () => {
    const dir = mkdtempSync(join(tmpdir(), "lock-"));
    const write = (remote: string) => writeFileSync(join(dir, "eliza.lock.json"), JSON.stringify({ remote, branch: "develop", commit: "a".repeat(40) }));
    write("/tmp/my eliza"); expect(readLock(dir).remote).toBe("/tmp/my eliza");
    write("https://github.com/example/eliza.git"); expect(readLock(dir).remote).toContain("eliza.git");
    write("https://github.com/example/my eliza.git"); expect(() => readLock(dir)).toThrow(/remote/);
    write("ext::sh -c id"); expect(() => readLock(dir)).toThrow(/remote/);
    write("fd::17"); expect(() => readLock(dir)).toThrow(/remote/);
  });
});
