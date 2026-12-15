import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-release-lock-owner-corrupt", () => {
  test("harness-release-lock-owner-corrupt", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("owner.token !== token"); }
    { expect(source).toContain("releaseLock"); }
  });
});
