import { describe, expect, test } from "vitest";
import { filterBarLabelOf } from "../src/components/console/FilterBar.tsx";

describe("ui-filterbar-padded-label-reset", () => {
  test("ui-filterbar-padded-label-reset", () => {
    expect(filterBarLabelOf("  Cadence  ")).toBe("Cadence"); expect(filterBarLabelOf("  Reset  ")).toBe("Reset");
    expect(filterBarLabelOf("   ")).toBeUndefined(); expect(filterBarLabelOf(undefined)).toBeUndefined(); expect(filterBarLabelOf("Reset")).toBe("Reset");
  });
});
