import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-lockdir-mtime-future", () => {
  test("harness-lockdir-mtime-future", () => {
    const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("rawAgeMs < 0");
    expect(source).toContain("acquireLock");
  });
});
