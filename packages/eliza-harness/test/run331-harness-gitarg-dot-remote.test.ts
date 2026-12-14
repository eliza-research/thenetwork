import { describe, expect, test } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readLock } from "../src/checkout.ts";

describe("harness-gitarg-dot-remote", () => {
  test("harness-gitarg-dot-remote", () => {
    const root = mkdtempSync(join(tmpdir(), "lockdot-")); const write = (remote: string) => writeFileSync(join(root, "eliza.lock.json"), JSON.stringify({ remote, branch: "develop", commit: "a".repeat(40) })); write("."); expect(() => readLock(root)).toThrow(/remote/); write(".."); expect(() => readLock(root)).toThrow(/remote/);
    write("../eliza"); expect(readLock(root).remote).toBe("../eliza");
  });
});
