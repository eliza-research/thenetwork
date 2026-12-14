import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-lockdir-symlink", () => {
  test("harness-lockdir-symlink", () => {
    const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("is a symlink, not a building lock directory");
    expect(source).toContain("acquireLock");
  });
});
