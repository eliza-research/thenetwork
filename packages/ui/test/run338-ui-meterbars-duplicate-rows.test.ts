import { describe, expect, test } from "vitest";
import { MeterBars } from "../src/components/console/MeterBars.tsx";

describe("ui-meterbars-duplicate-rows", () => {
  test("ui-meterbars-duplicate-rows", () => {
    const out = JSON.stringify(MeterBars({ rows: [{ key: "a", label: "Alpha", value: 4 }, { key: "a", label: "Again", value: 9 }, { key: "b", label: "Beta", value: 2 }], ranked: false })); expect(out).toContain("Alpha"); expect(out).not.toContain("Again"); expect(out).toContain("Beta");
    expect(JSON.stringify(MeterBars({ rows: [{ key: "a", label: "Alpha", value: 4 }] }))).toContain("Alpha");
    const rankedOut = JSON.stringify(MeterBars({ rows: [{ key: "a", label: "Alpha", value: 0 }, { key: "a", label: "Again", value: 9 }, { key: "b", label: "Beta", value: 2 }] })); expect(rankedOut).toContain("Again"); expect(rankedOut).toContain("Beta"); expect(rankedOut).not.toContain("Alpha");
  });
});
