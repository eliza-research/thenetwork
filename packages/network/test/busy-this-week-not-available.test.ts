import { describe, expect, it } from "vitest";
import { explicitlyBusyThisWeek } from "../src/classify.ts";

describe("busy-this-week phrasings", () => {
  it("reads not-available/booked forms like busy", () => {
    expect(explicitlyBusyThisWeek("not available this week")).toBe(true);
    expect(explicitlyBusyThisWeek("no availability this week")).toBe(true);
    expect(explicitlyBusyThisWeek("booked solid this week")).toBe(true);
    expect(explicitlyBusyThisWeek("I'm booked this week")).toBe(true);
    expect(explicitlyBusyThisWeek("busy this week")).toBe(true);
    expect(explicitlyBusyThisWeek("not available this weekend")).toBe(false);
  });
});
