import { describe, expect, test } from "vitest";
import { filterBarLabelOf, filterBarRoleOf } from "../src/components/console/FilterBar.tsx";

describe("ui-filterbar-padded-aria-label", () => {
  test("ui-filterbar-padded-aria-label", () => {
    expect(filterBarLabelOf("  Queue filters  ")).toBe("Queue filters"); expect(filterBarRoleOf("Queue filters", undefined)).toBe("region"); expect(filterBarRoleOf("   ", undefined)).toBeUndefined(); expect(filterBarRoleOf("Queue filters", "group")).toBe("group");
    expect(filterBarLabelOf("   ")).toBeUndefined(); expect(filterBarLabelOf(undefined)).toBeUndefined(); expect(filterBarLabelOf("Queue filters")).toBe("Queue filters");
  });
});
