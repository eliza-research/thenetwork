import { describe, expect, it } from "vitest";
import { biasMonitor } from "../src/packs/dating/biasMonitor.ts";

const row = (group: string, proposals: number) => ({ group, memberMonths: 10, proposals, dates: 1, secondDates: 0 });

describe("biasMonitor non-finite rows", () => {
  it("one NaN row does not poison the whole report", () => {
    const r = biasMonitor([row("a", 5), row("b", 5), { group: "a", memberMonths: Number.NaN, proposals: 1, dates: 0, secondDates: 0 }], { minN: 1 });
    expect(r.overall.proposals).toBeCloseTo(0.5);
    expect(r.groups.a).toMatchObject({ n: 1, memberMonths: 10 });
    expect(r.groups.b!.ratio.proposals).toBeCloseTo(1);
  });
  it("Infinity and negative counts are dropped, finite rows kept", () => {
    const r = biasMonitor([row("a", 2), { group: "b", memberMonths: 10, proposals: Number.POSITIVE_INFINITY, dates: 0, secondDates: 0 }, { group: "c", memberMonths: -5, proposals: 1, dates: 0, secondDates: 0 }], { minN: 1 });
    expect(Object.keys(r.groups)).toEqual(["a"]);
    expect(r.overall.proposals).toBeCloseTo(0.2);
  });
});
