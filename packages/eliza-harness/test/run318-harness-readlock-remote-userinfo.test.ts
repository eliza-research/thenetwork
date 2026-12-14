import { describe, expect, test } from "vitest";
import { readLock } from "../src/checkout.ts"; import { mkdtempSync, writeFileSync } from "node:fs"; import { tmpdir } from "node:os"; import { join } from "node:path";

describe("harness-readlock-remote-userinfo", () => {
  test("harness-readlock-remote-userinfo", () => {
    const dir = mkdtempSync(join(tmpdir(), "lock-"));
    const write = (remote: string) => writeFileSync(join(dir, "eliza.lock.json"), JSON.stringify({ remote, branch: "develop", commit: "a".repeat(40) }));
    write("https://user:secret@github.com/example/eliza.git"); expect(() => readLock(dir)).toThrow(/userinfo/);
    write("git@github.com:example/eliza.git"); expect(readLock(dir).remote).toContain("git@github.com");
  });
});
