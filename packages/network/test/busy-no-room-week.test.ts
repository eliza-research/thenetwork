import { describe, expect, test } from "vitest";
import { explicitlyBusyThisWeek } from "../src/classify.ts";

describe("busy no room this week", () => {
  test("no room and fully committed are busy this week", () => {
    expect(explicitlyBusyThisWeek("No room this week")).toBe(true);
    expect(explicitlyBusyThisWeek("Fully committed this week")).toBe(true);
    expect(explicitlyBusyThisWeek("Busy this week")).toBe(true);
    expect(explicitlyBusyThisWeek("No room at the venue")).toBe(false);
  });
});
