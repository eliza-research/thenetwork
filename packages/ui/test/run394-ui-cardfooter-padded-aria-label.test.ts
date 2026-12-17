import { describe, expect, test } from "vitest";
import { cardFooterLabelOf, cardFooterRoleOf } from "../src/components/Card.tsx";

describe("ui-cardfooter-padded-aria-label", () => {
  test("ui-cardfooter-padded-aria-label", () => {
    expect(cardFooterLabelOf("  Card actions  ")).toBe("Card actions"); expect(cardFooterRoleOf("Card actions", undefined)).toBe("region"); expect(cardFooterRoleOf("   ", undefined)).toBeUndefined(); expect(cardFooterRoleOf("Card actions", "group")).toBe("group");
    expect(cardFooterLabelOf("   ")).toBeUndefined(); expect(cardFooterLabelOf(undefined)).toBeUndefined(); expect(cardFooterLabelOf("Card actions")).toBe("Card actions");
    expect(cardFooterRoleOf("Card actions", "")).toBe("region");
    expect(cardFooterRoleOf("Card actions", "   ")).toBe("region");
    expect(cardFooterRoleOf(undefined, undefined, "footer-heading")).toBe("region");
    expect(cardFooterRoleOf(undefined, "", "   ")).toBeUndefined();
  });
});
