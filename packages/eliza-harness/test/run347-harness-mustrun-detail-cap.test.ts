import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-mustrun-detail-cap", () => {
  test("harness-mustrun-detail-cap", () => {
    const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8");
    expect(source).toContain("[...rawDetail].slice(0, 4000)");
    expect(source).toContain("mustRun");
  });
});
