import { describe, expect, test } from "vitest";
import { explicitlyBusyThisWeek } from "../src/classify.ts";

describe("busy no bandwidth this week", () => {
  test("no bandwidth/capacity and overcommitted are busy this week", () => {
    expect(explicitlyBusyThisWeek("No bandwidth this week")).toBe(true);
    expect(explicitlyBusyThisWeek("Overcommitted this week")).toBe(true);
    expect(explicitlyBusyThisWeek("Busy this week")).toBe(true);
    expect(explicitlyBusyThisWeek("No bandwidth at the venue")).toBe(false);
  });
});
