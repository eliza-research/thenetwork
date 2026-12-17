import { describe, expect, test } from "vitest";
import { legalTextOf } from "../src/components/LegalDocument.tsx";

describe("ui-legaldocument-padded-effective-intro", () => {
  test("ui-legaldocument-padded-effective-intro", () => {
    expect(legalTextOf("  Effective 2026  ")).toBe("Effective 2026"); expect(legalTextOf("  These terms  ")).toBe("These terms");
    expect(legalTextOf("   ")).toBe(""); expect(legalTextOf("Effective 2026")).toBe("Effective 2026");
    expect(legalTextOf(2026)).toBe(2026);
  });
});
