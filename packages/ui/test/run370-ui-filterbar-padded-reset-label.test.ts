import { describe, expect, test } from "vitest";
import { filterResetLabelOf } from "../src/components/console/FilterBar.tsx";

describe("ui-filterbar-padded-reset-label", () => {
  test("ui-filterbar-padded-reset-label", () => {
    expect(filterResetLabelOf("  Clear filters  ")).toBe("Clear filters");
    expect(filterResetLabelOf("Reset")).toBe("Reset"); expect(filterResetLabelOf("   ")).toBe("Reset"); expect(filterResetLabelOf(undefined)).toBe("Reset");
  });
});
