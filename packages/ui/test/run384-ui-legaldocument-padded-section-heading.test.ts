import { describe, expect, test } from "vitest";
import { legalHeadingOf } from "../src/components/LegalDocument.tsx";

describe("ui-legaldocument-padded-section-heading", () => {
  test("ui-legaldocument-padded-section-heading", () => {
    expect(legalHeadingOf("  Your data  ")).toBe("Your data");
    expect(legalHeadingOf("   ")).toBe(""); expect(legalHeadingOf("Your data")).toBe("Your data");
    expect(legalHeadingOf("  Text messages  ")).toBe("Text messages");
  });
});
