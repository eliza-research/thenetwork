import { describe, expect, it } from "vitest";
import { formatCrossDomainBridge } from "../src/copy.ts";

describe("formatCrossDomainBridge whitespace brand", () => {
  it("a whitespace-only brand name falls back to the Network", () => {
    expect(formatCrossDomainBridge("dating", { brandName: "   " })).toContain("dating intros on the Network separately?");
    expect(formatCrossDomainBridge("work", { brandName: " " })).toContain("work intros on the Network?");
    expect(formatCrossDomainBridge("friends", { brandName: "  " })).toContain("strictly platonic on the Network.");
  });
  it("a real brand name is unchanged", () => {
    expect(formatCrossDomainBridge("dating", { brandName: "slop.date" })).toContain("dating intros on slop.date separately?");
    expect(formatCrossDomainBridge("dating")).toContain("dating intros on the Network separately?");
  });
});
