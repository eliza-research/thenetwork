import { describe, expect, test } from "vitest";
import { MeterBars } from "../src/components/console/MeterBars.tsx";

describe("ui-meterbars-nan-value", () => {
  test("ui-meterbars-nan-value", () => {
    const out = JSON.stringify(MeterBars({ rows: [{ key: "a", label: "A", value: Number.NaN }, { key: "b", label: "B", value: 4 }], ranked: false })); expect(out).not.toContain("NaN");
    const ok = JSON.stringify(MeterBars({ rows: [{ key: "a", label: "A", value: 4 }] })); expect(ok).toContain("4");
  });
});
