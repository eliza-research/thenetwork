import { describe, expect, test } from "vitest";
import { explicitlyBusyThisWeek } from "../src/classify.ts";

describe("explicitlyBusyThisWeek all-week forms", () => {
  test("all-week and no-time forms read as busy", () => {
    expect(explicitlyBusyThisWeek("busy all week")).toBe(true);
    expect(explicitlyBusyThisWeek("booked all week")).toBe(true);
    expect(explicitlyBusyThisWeek("no time this week")).toBe(true);
    expect(explicitlyBusyThisWeek("busy this week")).toBe(true);
    expect(explicitlyBusyThisWeek("free this week")).toBe(false);
  });
});
