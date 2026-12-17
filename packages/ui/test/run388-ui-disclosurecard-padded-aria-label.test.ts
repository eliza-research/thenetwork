import { describe, expect, test } from "vitest";
import { disclosureCardLabelOf } from "../src/components/console/DisclosureCard.tsx";

describe("ui-disclosurecard-padded-aria-label", () => {
  test("ui-disclosurecard-padded-aria-label", () => {
    expect(disclosureCardLabelOf("  Case  ")).toBe("Case");
    expect(disclosureCardLabelOf("   ")).toBeUndefined(); expect(disclosureCardLabelOf(undefined)).toBeUndefined(); expect(disclosureCardLabelOf("Case")).toBe("Case");
  });
});
