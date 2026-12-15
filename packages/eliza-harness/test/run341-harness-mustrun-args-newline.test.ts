import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-mustrun-args-newline", () => {
  test("harness-mustrun-args-newline", () => {
    const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("replace(/[\\r\\n]+/g, \" \")");
    expect(source).toContain("mustRun");
  });
});
