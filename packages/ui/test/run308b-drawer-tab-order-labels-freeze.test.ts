import { describe, expect, test } from "vitest";
import { drawerTabLabel, drawerTabOrder } from "../src/components/console/DrawerTabs.tsx";

describe("console drawer tab order/labels", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(drawerTabOrder)).toBe(true);
    expect(Object.isFrozen(drawerTabLabel)).toBe(true);
  });
});
