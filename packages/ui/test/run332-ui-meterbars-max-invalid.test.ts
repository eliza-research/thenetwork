import { describe, expect, test } from "vitest";
import { MeterBars } from "../src/components/console/MeterBars.tsx";

describe("ui-meterbars-max-invalid", () => {
  test("ui-meterbars-max-invalid", () => {
    const rows = [{ key: "a", label: "A", value: 5 }, { key: "b", label: "B", value: 10 }]; expect(JSON.stringify(MeterBars({ rows, max: Number.NaN }))).toContain("scaleX(0.5)"); expect(JSON.stringify(MeterBars({ rows, max: 0 }))).not.toContain("scaleX(1) scaleX(1)"); expect(JSON.stringify(MeterBars({ rows, max: -3 }))).toContain("scaleX(0.5)");
    expect(JSON.stringify(MeterBars({ rows, max: 20 }))).toContain("scaleX(0.25)");
  });
});
