import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-lockowner-startedat-future", () => {
  test("harness-lockowner-startedat-future", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("startedAt > Date.now()"); }
    { expect(source).toContain("readLockOwner"); }
  });
});
