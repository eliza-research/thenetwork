import { describe, expect, test } from "vitest";
import { searchBoxLabelOf } from "../src/components/console/SearchBox.tsx";

describe("ui-searchbox-padded-label", () => {
  test("ui-searchbox-padded-label", () => {
    expect(searchBoxLabelOf("  Search lanes  ")).toBe("Search lanes");
    expect(searchBoxLabelOf("Search")).toBe("Search"); expect(searchBoxLabelOf("   ")).toBe("Search members, neighborhoods and opportunity ids"); expect(searchBoxLabelOf(undefined)).toBe("Search members, neighborhoods and opportunity ids");
  });
});
