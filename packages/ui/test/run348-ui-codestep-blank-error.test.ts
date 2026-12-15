import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("ui-codestep-blank-error", () => {
  test("ui-codestep-blank-error", () => {
    { const source = readFileSync(new URL("../src/components/CodeStep.tsx", import.meta.url), "utf8"); expect(source).toContain("const error = typeof rawError === \"string\" && rawError.trim() ? rawError : undefined;"); }
    { expect(source).toContain("CodeStep"); }
  });
});
