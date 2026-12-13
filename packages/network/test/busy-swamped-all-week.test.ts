import { describe, expect, test } from "vitest";
import { explicitlyBusyThisWeek } from "../src/classify.ts";

describe("explicitlyBusyThisWeek swamped forms", () => {
  test("swamped all-week and calendar-full forms read as busy", () => {
    expect(explicitlyBusyThisWeek("swamped all week")).toBe(true);
    expect(explicitlyBusyThisWeek("slammed all week")).toBe(true);
    expect(explicitlyBusyThisWeek("my calendar is full this week")).toBe(true);
    expect(explicitlyBusyThisWeek("no openings this week")).toBe(true);
    expect(explicitlyBusyThisWeek("free this week")).toBe(false);
  });
});
