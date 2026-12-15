import { describe, expect, test } from "vitest";
import { Kpi } from "../src/components/console/Kpi.tsx";

describe("ui-kpi-blank-label-value", () => {
  test("ui-kpi-blank-label-value", () => {
    { const out = JSON.stringify(Kpi({ label: " ", value: Number.NaN })); expect(out).toContain("Metric"); expect(out).toContain("—"); expect(out).not.toContain("NaN"); }
    { const out = JSON.stringify(Kpi({ label: "Members", value: "42" })); expect(out).toContain("Members"); expect(out).toContain("42"); }
  });
});
