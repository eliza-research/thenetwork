import { describe, expect, test } from "vitest";
import { topBarLabelOf } from "../src/components/console/TopBar.tsx";

describe("ui-topbar-padded-aria-label", () => {
  test("ui-topbar-padded-aria-label", () => {
    expect(topBarLabelOf("  Console bar  ")).toBe("Console bar");
    expect(topBarLabelOf("   ")).toBeUndefined(); expect(topBarLabelOf(undefined)).toBeUndefined(); expect(topBarLabelOf("Console bar")).toBe("Console bar");
  });
});
