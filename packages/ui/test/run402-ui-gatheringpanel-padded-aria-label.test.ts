import { describe, expect, test } from "vitest";
import { gatheringPanelLabelOf } from "../src/components/console/GatheringPanel.tsx";

describe("ui-gatheringpanel-padded-aria-label", () => {
  test("ui-gatheringpanel-padded-aria-label", () => {
    expect(gatheringPanelLabelOf("  Gatherings  ")).toBe("Gatherings");
    expect(gatheringPanelLabelOf("   ")).toBeUndefined(); expect(gatheringPanelLabelOf(undefined)).toBeUndefined(); expect(gatheringPanelLabelOf("Gatherings")).toBe("Gatherings");
  });
});
