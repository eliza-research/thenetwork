import { describe, expect, test } from "vitest";
import { popoverLabelOf } from "../src/components/Popover.tsx";

describe("ui-popover-padded-aria-label", () => {
  test("ui-popover-padded-aria-label", () => {
    expect(popoverLabelOf("  Filters  ")).toBe("Filters");
    expect(popoverLabelOf("Filters")).toBe("Filters"); expect(popoverLabelOf("   ")).toBeUndefined(); expect(popoverLabelOf(undefined)).toBeUndefined();
  });
});
