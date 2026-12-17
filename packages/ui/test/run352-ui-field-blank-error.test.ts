import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("ui-field-blank-error", () => {
  test("ui-field-blank-error", () => {
    const source = readFileSync(new URL("../src/components/Field.tsx", import.meta.url), "utf8");
    expect(source).toContain("error = undefined");
    expect(source).toContain("describedBy");
    expect(source).toContain('...(describedBy ? { "aria-describedby": describedBy } : {})');
    expect(source).toContain('...(error ? { "aria-invalid": true } : {})');
  });
});
