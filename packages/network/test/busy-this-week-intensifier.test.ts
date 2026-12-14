import { describe, expect, test } from "vitest";
import { explicitlyBusyThisWeek } from "../src/classify.ts";

describe("explicitlyBusyThisWeek intensifiers", () => {
  test("an intensified busy form reads like the bare form", () => {
    expect(explicitlyBusyThisWeek("I'm really busy this week")).toBe(true);
    expect(explicitlyBusyThisWeek("very busy this week")).toBe(true);
    expect(explicitlyBusyThisWeek("fully booked this week")).toBe(true);
    expect(explicitlyBusyThisWeek("completely booked this week")).toBe(true);
    expect(explicitlyBusyThisWeek("totally swamped this week")).toBe(true);
  });

  test("a negated or next-week form stays false", () => {
    expect(explicitlyBusyThisWeek("I'm not really busy this week")).toBe(false);
    expect(explicitlyBusyThisWeek("not fully booked this week")).toBe(false);
    expect(explicitlyBusyThisWeek("really busy next week")).toBe(false);
  });
});
