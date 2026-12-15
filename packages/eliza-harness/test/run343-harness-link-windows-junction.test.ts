import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-link-windows-junction", () => {
  test("harness-link-windows-junction", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("junction"); }
    { expect(source).toContain("symlinkSync"); }
  });
});
