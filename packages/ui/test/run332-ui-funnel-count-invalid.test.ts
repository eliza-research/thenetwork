import { describe, expect, test } from "vitest";
import { FunnelChart } from "../src/components/console/FunnelChart.tsx";

describe("ui-funnel-count-invalid", () => {
  test("ui-funnel-count-invalid", () => {
    const steps = [{ key: "a", label: "A", count: 100 }, { key: "b", label: "B", count: Number.NaN }]; expect(JSON.stringify(FunnelChart({ steps }))).not.toContain("NaN"); const steps2 = [{ key: "a", label: "A", count: 100 }, { key: "b", label: "B", count: -5 }]; expect(JSON.stringify(FunnelChart({ steps: steps2 }))).not.toContain("-5%");
    const steps3 = [{ key: "a", label: "A", count: 100 }, { key: "b", label: "B", count: 50 }]; expect(JSON.stringify(FunnelChart({ steps: steps3 }))).toContain("50%");
  });
});
