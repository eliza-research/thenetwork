import { describe, expect, test } from "vitest";
import { heldItemCardLabelOf } from "../src/components/console/HeldItemCard.tsx";

describe("ui-helditemcard-padded-aria-label", () => {
  test("ui-helditemcard-padded-aria-label", () => {
    expect(heldItemCardLabelOf("  Held photo  ")).toBe("Held photo");
    expect(heldItemCardLabelOf("   ")).toBeUndefined(); expect(heldItemCardLabelOf(undefined)).toBeUndefined(); expect(heldItemCardLabelOf("Held photo")).toBe("Held photo");
  });
});
