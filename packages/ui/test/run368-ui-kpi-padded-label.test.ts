import { describe, expect, test } from "vitest";
import { kpiLabelOf } from "../src/components/console/Kpi.tsx";

describe("ui-kpi-padded-label", () => {
  test("ui-kpi-padded-label", () => {
    expect(kpiLabelOf("  Merged  ")).toBe("Merged");
    expect(kpiLabelOf("Merged")).toBe("Merged"); expect(kpiLabelOf("Open PRs")).toBe("Open PRs");
  });
});
