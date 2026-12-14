import { describe, expect, test } from "vitest";
import { FilterBar } from "../src/components/console/FilterBar.tsx";

describe("ui-filterbar-duplicate-items", () => {
  test("ui-filterbar-duplicate-items", () => {
    const out = JSON.stringify(FilterBar({ drawerOpen: false, tab: "ReviewTab", items: [{ filterKey: "RangeKey", label: "Range", control: "one" }, { filterKey: "RangeKey", label: "Again", control: "two" }] })); expect(out).toContain("Range"); expect(out).not.toContain("Again");
    const ok = JSON.stringify(FilterBar({ drawerOpen: false, tab: "ReviewTab", items: [{ filterKey: "RangeKey", label: "Range", control: "one" }] })); expect(ok).toContain("Range");
  });
});
