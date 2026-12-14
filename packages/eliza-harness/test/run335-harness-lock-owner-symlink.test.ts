import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-lock-owner-symlink", () => {
  test("harness-lock-owner-symlink", () => {
    const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("lstatSync(ownerFile).isSymbolicLink()");
    expect(source).toContain("readLockOwner");
  });
});
