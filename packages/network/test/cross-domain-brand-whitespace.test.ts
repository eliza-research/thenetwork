import { describe, expect, it } from "vitest";
import { formatCrossDomainBridge } from "../src/copy.ts";

describe("formatCrossDomainBridge whitespace brand", () => {
  it("a whitespace-only brand name falls back to the Network", () => {
    expect(formatCrossDomainBridge("love", { brandName: "   " })).toContain("love intros on the Network separately?");
    expect(formatCrossDomainBridge("work", { brandName: " " })).toContain("work intros on the Network?");
    expect(formatCrossDomainBridge("friendship", { brandName: "  " })).toContain("strictly platonic on the Network.");
  });
  it("a real brand name is unchanged", () => {
    expect(formatCrossDomainBridge("love", { brandName: "slop.date" })).toContain("love intros on slop.date separately?");
    expect(formatCrossDomainBridge("love")).toContain("love intros on the Network separately?");
  });
});
