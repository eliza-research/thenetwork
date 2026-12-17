import { describe, expect, test } from "vitest";
import { tabsContentLabelOf } from "../src/components/Tabs.tsx";

describe("ui-tabscontent-padded-aria-label", () => {
  test("ui-tabscontent-padded-aria-label", () => {
    expect(tabsContentLabelOf("  Overview panel  ")).toBe("Overview panel");
    expect(tabsContentLabelOf("   ")).toBeUndefined(); expect(tabsContentLabelOf(undefined)).toBeUndefined(); expect(tabsContentLabelOf("Overview panel")).toBe("Overview panel");
  });
});
