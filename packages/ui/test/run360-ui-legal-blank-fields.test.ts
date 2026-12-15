import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("../src/components/LegalDocument.tsx", import.meta.url), "utf8");

describe("ui-legal-blank-fields", () => {
  test("ui-legal-blank-fields", () => {
    expect(source).toContain("text.title.trim()");
    expect(source).toContain("LegalDocument");
  });
});
