import { describe, expect, test } from "vitest";
import { FunnelChart } from "../src/components/console/FunnelChart.tsx";

describe("ui-funnel-duplicate-steps", () => {
  test("ui-funnel-duplicate-steps", () => {
    { const out = JSON.stringify(FunnelChart({ steps: [{ key: "a", label: " ", count: 10 }, { key: "a", label: "Again", count: 5 }, { key: "b", label: "Done", count: 2 }] })); expect(out).toContain("Stage"); expect(out).not.toContain("Again"); }
    { const out = JSON.stringify(FunnelChart({ steps: [{ key: "a", label: "Joined", count: 10 }] })); expect(out).toContain("Joined"); }
  });
});
