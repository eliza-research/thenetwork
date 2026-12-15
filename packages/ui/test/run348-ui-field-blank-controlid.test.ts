import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("ui-field-blank-controlid", () => {
  test("ui-field-blank-controlid", () => {
    { const source = readFileSync(new URL("../src/components/Field.tsx", import.meta.url), "utf8"); expect(source).toContain("const id = typeof controlId === \"string\" && controlId.trim() ? controlId.trim() : generatedId;"); }
    { expect(source).toContain("export function Field"); }
  });
});
