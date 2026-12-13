import { describe, expect, test } from "vitest";
import { explicitlyBusyThisWeek } from "../src/classify.ts";

describe("explicitlyBusyThisWeek fully booked forms", () => {
  test("fully booked and tied up read as busy", () => {
    expect(explicitlyBusyThisWeek("fully booked this week")).toBe(true);
    expect(explicitlyBusyThisWeek("I'm tied up all week")).toBe(true);
    expect(explicitlyBusyThisWeek("busy this week")).toBe(true);
    expect(explicitlyBusyThisWeek("free this week")).toBe(false);
  });
});
