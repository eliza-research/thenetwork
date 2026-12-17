import { describe, expect, test } from "vitest";
import { proposeTrayLabelOf, proposeTrayRoleOf } from "../src/components/console/ProposeTray.tsx";

describe("ui-proposetray-padded-aria-label", () => {
  test("ui-proposetray-padded-aria-label", () => {
    expect(proposeTrayLabelOf("  Picked members tray  ")).toBe("Picked members tray"); expect(proposeTrayRoleOf("Picked members tray", undefined)).toBe("region"); expect(proposeTrayRoleOf("   ", undefined)).toBeUndefined(); expect(proposeTrayRoleOf("Picked members tray", "group")).toBe("group");
    expect(proposeTrayLabelOf("   ")).toBeUndefined(); expect(proposeTrayLabelOf(undefined)).toBeUndefined(); expect(proposeTrayLabelOf("Picked members tray")).toBe("Picked members tray");
  });
});
