import { describe, expect, test } from "vitest";
import { tabsTriggerLabelOf } from "../src/components/Tabs.tsx";

describe("ui-tabstrigger-padded-aria-label", () => {
  test("ui-tabstrigger-padded-aria-label", () => {
    expect(tabsTriggerLabelOf("  Overview tab  ")).toBe("Overview tab");
    expect(tabsTriggerLabelOf("   ")).toBeUndefined(); expect(tabsTriggerLabelOf(undefined)).toBeUndefined(); expect(tabsTriggerLabelOf("Overview tab")).toBe("Overview tab");
  });
});
