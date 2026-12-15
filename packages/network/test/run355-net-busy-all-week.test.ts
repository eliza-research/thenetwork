import { describe, expect, test } from "vitest";
import { explicitlyBusyThisWeek } from "../src/classify.ts";

describe("net-busy-all-week", () => {
  test("net-busy-all-week", () => {
    expect(explicitlyBusyThisWeek("busy all week")).toBe(true);
    expect(explicitlyBusyThisWeek("fully booked this week")).toBe(true);
    expect(explicitlyBusyThisWeek("no time this week")).toBe(true);
    expect(explicitlyBusyThisWeek("busy this week but friday works")).toBe(false);
  });
});
