import { describe, expect, test } from "vitest";
import { drawerCollapseLabelOf } from "../src/components/console/DrawerTabs.tsx";

describe("ui-drawertabs-padded-collapse-label", () => {
  test("ui-drawertabs-padded-collapse-label", () => {
    expect(drawerCollapseLabelOf("  Collapse drawer  ")).toBe("Collapse drawer");
    expect(drawerCollapseLabelOf("Collapse")).toBe("Collapse"); expect(drawerCollapseLabelOf("   ")).toBe("Collapse"); expect(drawerCollapseLabelOf(undefined)).toBe("Collapse");
  });
});
