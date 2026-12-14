import { describe, expect, test } from "vitest";
import { MeterBars } from "../src/components/console/MeterBars.tsx";

describe("ui-meterbars-limit-invalid", () => {
  test("ui-meterbars-limit-invalid", () => {
    const rows = [{ key: "a", label: "A", value: 5 }, { key: "b", label: "B", value: 10 }]; expect(JSON.stringify(MeterBars({ rows, limit: Number.NaN }))).toContain("scaleX(0.5)"); expect(JSON.stringify(MeterBars({ rows, limit: -1 }))).toContain("scaleX(1)");
    const rows2 = [{ key: "a", label: "A", value: 5 }, { key: "b", label: "B", value: 10 }]; expect(JSON.stringify(MeterBars({ rows: rows2, limit: 1 }))).not.toContain("scaleX(0.5)");
  });
});
