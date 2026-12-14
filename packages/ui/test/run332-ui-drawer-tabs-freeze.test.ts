import { describe, expect, test } from "vitest";
import { drawerTabLabel, drawerTabOrder } from "../src/components/console/DrawerTabs.tsx";

describe("ui-drawer-tabs-freeze", () => {
  test("ui-drawer-tabs-freeze", () => {
    expect(Object.isFrozen(drawerTabOrder)).toBe(true); expect(Object.isFrozen(drawerTabLabel)).toBe(true); expect(() => (drawerTabOrder as string[]).push("GameTab")).toThrow();
    expect(drawerTabOrder[0]).toBe("ReviewTab"); expect(drawerTabLabel.ReviewTab).toBe("Review");
  });
});
