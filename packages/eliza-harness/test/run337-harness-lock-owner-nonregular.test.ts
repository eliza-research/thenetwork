import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-lock-owner-nonregular", () => {
  test("harness-lock-owner-nonregular", () => {
    const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("lstatSync(ownerFile).isFile()");
    expect(source).toContain("readLockOwner");
  });
});
