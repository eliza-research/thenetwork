import { describe, expect, test } from "vitest";
import { kpiGridLabelOf, kpiGridRoleOf } from "../src/components/console/KpiGrid.tsx";

describe("ui-kpigrid-padded-aria-label", () => {
  test("ui-kpigrid-padded-aria-label", () => {
    expect(kpiGridLabelOf("  Key numbers  ")).toBe("Key numbers"); expect(kpiGridRoleOf("Key numbers", undefined)).toBe("region"); expect(kpiGridRoleOf("   ", undefined)).toBeUndefined(); expect(kpiGridRoleOf("Key numbers", "group")).toBe("group");
    expect(kpiGridLabelOf("   ")).toBeUndefined(); expect(kpiGridLabelOf(undefined)).toBeUndefined(); expect(kpiGridLabelOf("Key numbers")).toBe("Key numbers");
    expect(kpiGridRoleOf("Key numbers", "")).toBe("region");
    expect(kpiGridRoleOf("Key numbers", "   ")).toBe("region");
    expect(kpiGridRoleOf(undefined, undefined, "kpi-heading")).toBe("region");
    expect(kpiGridRoleOf(undefined, "", "   ")).toBeUndefined();
  });
});
