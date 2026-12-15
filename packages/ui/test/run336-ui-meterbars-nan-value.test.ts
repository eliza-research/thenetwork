import { describe, expect, test } from "vitest";
import { MeterBars } from "../src/components/console/MeterBars.tsx";

describe("ui-meterbars-nan-value", () => {
  test("ui-meterbars-nan-value", () => {
    const out = JSON.stringify(MeterBars({ rows: [{ key: "a", label: "A", value: Number.NaN }, { key: "b", label: "B", value: 4 }], ranked: false })); expect(out).not.toContain("NaN");
    const ok = JSON.stringify(MeterBars({ rows: [{ key: "a", label: "A", value: 4 }] })); expect(ok).toContain("4"); const custom = JSON.stringify(MeterBars({ rows: [{ key: "a", label: "A", value: Number.NaN }, { key: "b", label: "B", value: Number.POSITIVE_INFINITY }], ranked: false, format: (value) => `v=${value}` })); expect(custom).not.toContain("NaN"); expect(custom).not.toContain("Infinity"); expect(custom).toContain("v=0");
  });
});
