import { describe, expect, test } from "vitest";
import { MeterBars } from "../src/components/console/MeterBars.tsx";

describe("ui-meterbars-broken-max", () => {
  test("ui-meterbars-broken-max", () => {
    { const out = JSON.stringify(MeterBars({ rows: [{ key: "a", label: "A", value: 5 }, { key: "b", label: "B", value: 10 }], max: 0 })); expect(out).toContain("scaleX(0.5)"); expect(out).not.toContain("Infinity"); const nan = JSON.stringify(MeterBars({ rows: [{ key: "a", label: "A", value: 5 }], max: NaN })); expect(nan).not.toContain("NaN"); }
    { const out = JSON.stringify(MeterBars({ rows: [{ key: "a", label: "A", value: 5 }], max: 10 })); expect(out).toContain("scaleX(0.5)"); }
  });
});
