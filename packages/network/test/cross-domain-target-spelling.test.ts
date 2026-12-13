import { describe, expect, test } from "vitest";
import { formatCrossDomainBridge } from "../src/copy.ts";
describe("formatCrossDomainBridge target spelling", () => {
  test("padded capitalised targets read as their lane", () => {
    expect(formatCrossDomainBridge(" Dating " as never)).toContain("dating intros");
    expect(formatCrossDomainBridge("Work" as never)).toContain("work intros");
    expect(formatCrossDomainBridge("friends")).toContain("friend circle");
  });
});
