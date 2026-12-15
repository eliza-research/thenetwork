import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-alignment-workspace-version", () => {
  test("harness-alignment-workspace-version", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("workspace:"); }
    { expect(source).toContain("assertRuntimeAlignment"); }
  });
});
