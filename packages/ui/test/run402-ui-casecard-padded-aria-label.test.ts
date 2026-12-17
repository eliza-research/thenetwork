import { describe, expect, test } from "vitest";
import { caseCardLabelOf } from "../src/components/console/CaseCard.tsx";

describe("ui-casecard-padded-aria-label", () => {
  test("ui-casecard-padded-aria-label", () => {
    expect(caseCardLabelOf("  Member case  ")).toBe("Member case");
    expect(caseCardLabelOf("   ")).toBeUndefined(); expect(caseCardLabelOf(undefined)).toBeUndefined(); expect(caseCardLabelOf("Member case")).toBe("Member case");
  });
});
