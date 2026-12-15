import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("ui-legaldocument-duplicate-heading", () => {
  test("ui-legaldocument-duplicate-heading", () => {
    { const source = readFileSync(new URL("../src/components/LegalDocument.tsx", import.meta.url), "utf8"); expect(source).toContain("key={`${index}-${section.heading}`}"); }
    { expect(source).toContain("LegalDocument"); }
  });
});
