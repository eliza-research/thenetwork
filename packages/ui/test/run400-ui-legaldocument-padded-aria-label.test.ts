import { describe, expect, test } from "vitest";
import { legalDocumentLabelOf, legalDocumentRoleOf } from "../src/components/LegalDocument.tsx";

describe("ui-legaldocument-padded-aria-label", () => {
  test("ui-legaldocument-padded-aria-label", () => {
    expect(legalDocumentLabelOf("  Privacy policy  ")).toBe("Privacy policy"); expect(legalDocumentRoleOf("Privacy policy", undefined)).toBe("region"); expect(legalDocumentRoleOf("   ", undefined)).toBeUndefined(); expect(legalDocumentRoleOf("Privacy policy", "group")).toBe("group");
    expect(legalDocumentLabelOf("   ")).toBeUndefined(); expect(legalDocumentLabelOf(undefined)).toBeUndefined(); expect(legalDocumentLabelOf("Privacy policy")).toBe("Privacy policy");
  });
});
