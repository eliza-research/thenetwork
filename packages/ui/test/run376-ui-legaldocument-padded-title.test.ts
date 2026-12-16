import { describe, expect, test } from "vitest";
import { legalTitleOf } from "../src/components/LegalDocument.tsx";

describe("ui-legaldocument-padded-title", () => {
  test("ui-legaldocument-padded-title", () => {
    expect(legalTitleOf("  Privacy policy  ")).toBe("Privacy policy");
    expect(legalTitleOf("Privacy policy")).toBe("Privacy policy"); expect(legalTitleOf("Terms")).toBe("Terms");
  });
});
