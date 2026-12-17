import { describe, expect, test } from "vitest";
import { kpiLabelOf, kpiRoleOf } from "../src/components/console/Kpi.tsx";

describe("ui-kpi-padded-aria-label", () => {
  test("ui-kpi-padded-aria-label", () => {
    expect(kpiLabelOf("  Open cases  ")).toBe("Open cases"); expect(kpiRoleOf("Open cases", undefined)).toBe("region"); expect(kpiRoleOf("   ", undefined)).toBeUndefined(); expect(kpiRoleOf("Open cases", "group")).toBe("group");
    expect(kpiLabelOf("   ")).toBeUndefined(); expect(kpiLabelOf(undefined)).toBeUndefined(); expect(kpiLabelOf("Open cases")).toBe("Open cases");
  });
});
