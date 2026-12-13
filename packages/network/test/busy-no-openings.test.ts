import { describe, expect, test } from "vitest";
import { explicitlyBusyThisWeek } from "../src/classify.ts";

describe("busy no openings", () => {
  test("no-openings and booked-out phrasing is busy this week", () => {
    expect(explicitlyBusyThisWeek("no openings this week")).toBe(true);
    expect(explicitlyBusyThisWeek("nothing available this week")).toBe(true);
    expect(explicitlyBusyThisWeek("I'm booked out this week")).toBe(true);
    expect(explicitlyBusyThisWeek("I'm busy this week")).toBe(true);
    expect(explicitlyBusyThisWeek("I'm free this week")).toBe(false);
  });
});
