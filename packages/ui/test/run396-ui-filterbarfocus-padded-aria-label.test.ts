import { describe, expect, test } from "vitest";
import { filterBarFocusLabelOf, filterBarFocusRoleOf } from "../src/components/console/FilterBar.tsx";

describe("ui-filterbarfocus-padded-aria-label", () => {
  test("ui-filterbarfocus-padded-aria-label", () => {
    expect(filterBarFocusLabelOf("  Current focus  ")).toBe("Current focus"); expect(filterBarFocusRoleOf("Current focus", undefined)).toBe("region"); expect(filterBarFocusRoleOf("   ", undefined)).toBeUndefined(); expect(filterBarFocusRoleOf("Current focus", "group")).toBe("group");
    expect(filterBarFocusLabelOf("   ")).toBeUndefined(); expect(filterBarFocusLabelOf(undefined)).toBeUndefined(); expect(filterBarFocusLabelOf("Current focus")).toBe("Current focus");
  });
});
