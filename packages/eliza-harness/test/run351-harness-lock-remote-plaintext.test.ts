import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-lock-remote-plaintext", () => {
  test("harness-lock-remote-plaintext", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("plaintext"); }
    { expect(source).toContain("readLock"); }
  });
});
