import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-stamp-tmp-random", () => {
  test("harness-stamp-tmp-random", () => {
    const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("ready.tmp.${process.pid}.${randomBytes(6)");
    expect(source).toContain("stampPath");
  });
});
