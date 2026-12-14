import { describe, expect, test } from "vitest";
import { readLock } from "../src/checkout.ts"; import { mkdtempSync, writeFileSync } from "node:fs"; import { tmpdir } from "node:os"; import { join } from "node:path";

describe("harness-readlock-remote-url-shape", () => {
  test("harness-readlock-remote-url-shape", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lock-"));
    const write = (remote: string) => writeFileSync(join(dir, "eliza.lock.json"), JSON.stringify({ remote, branch: "develop", commit: "a".repeat(40) }));
    write("https://github.com/example/eliza.git?x=1"); expect(() => readLock(dir)).toThrow(/remote/);
    write("https://github.com"); expect(() => readLock(dir)).toThrow(/remote/);
    write("https://github.com/example/eliza.git"); expect(readLock(dir).remote).toContain("eliza.git");
    write("../eliza"); expect(readLock(dir).remote).toBe("../eliza");
  });
});
