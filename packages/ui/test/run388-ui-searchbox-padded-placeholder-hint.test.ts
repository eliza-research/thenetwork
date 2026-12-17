import { describe, expect, test } from "vitest";
import { searchBoxTextOf } from "../src/components/console/SearchBox.tsx";

describe("ui-searchbox-padded-placeholder-hint", () => {
  test("ui-searchbox-padded-placeholder-hint", () => {
    expect(searchBoxTextOf("  Search  ", "Search")).toBe("Search"); expect(searchBoxTextOf("  members  ", undefined)).toBe("members");
    expect(searchBoxTextOf("   ", "Search")).toBe("Search"); expect(searchBoxTextOf("   ", undefined)).toBeUndefined(); expect(searchBoxTextOf(undefined, "Search")).toBe("Search");
  });
});
