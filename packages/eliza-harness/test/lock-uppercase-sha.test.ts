import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { readLock } from "../src/checkout.ts";

const withLock = (commit: string) => {
  const dir = mkdtempSync(path.join(tmpdir(), "eliza-lock-"));
  writeFileSync(path.join(dir, "eliza.lock.json"), JSON.stringify({ remote: "https://example.invalid/eliza.git", branch: "main", commit }));
  return dir;
};

describe("readLock commit case forms", () => {
  test("an uppercase or mixed-case SHA reads as the lower-case pin", () => {
    const upper = withLock("ABCDEF0123456789ABCDEF0123456789ABCDEF01");
    const mixed = withLock(" AbCdEf0123456789abcdef0123456789ABCDEF01 ");
    try {
      expect(readLock(upper).commit).toBe("abcdef0123456789abcdef0123456789abcdef01");
      expect(readLock(mixed).commit).toBe("abcdef0123456789abcdef0123456789abcdef01");
    } finally {
      rmSync(upper, { recursive: true, force: true });
      rmSync(mixed, { recursive: true, force: true });
    }
  });

  test("a plain pin reads unchanged and a non-hex commit is still refused", () => {
    const plain = withLock("abcdef0123456789abcdef0123456789abcdef01");
    const bad = withLock("ghijef0123456789abcdef0123456789abcdef01");
    try {
      expect(readLock(plain).commit).toBe("abcdef0123456789abcdef0123456789abcdef01");
      expect(() => readLock(bad)).toThrow();
    } finally {
      rmSync(plain, { recursive: true, force: true });
      rmSync(bad, { recursive: true, force: true });
    }
  });
});
