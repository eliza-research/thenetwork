import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("core-fetch-null-body-status", () => {
  test("core-fetch-null-body-status", () => {
    { const source = readFileSync(new URL("../src/runtime/fetch.ts", import.meta.url), "utf8"); expect(source).toContain("status === 101 || status === 103"); }
    { expect(source).toContain("fetchWithHost"); }
  });
});
