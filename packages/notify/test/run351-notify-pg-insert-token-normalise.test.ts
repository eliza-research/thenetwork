import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("notify-pg-insert-token-normalise", () => {
  test("notify-pg-insert-token-normalise", () => {
    { const source = readFileSync(new URL("../src/pg-store.ts", import.meta.url), "utf8"); expect(source).toContain("t.token.trim().toUpperCase()"); }
    { expect(readFileSync(new URL("../src/pg-store.ts", import.meta.url), "utf8")).toContain("insertToken"); }
  });
});
