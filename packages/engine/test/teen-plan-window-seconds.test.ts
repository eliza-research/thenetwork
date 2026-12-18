import { describe, expect, test } from "vitest";
import { teenPlanWindowAllowed } from "../src/plans.ts";

const slot = (start: number, minutes: number) => ({ start, end: start + minutes * 60000 }) as never;
const at = (hour: number, minute: number, second = 0) => Date.UTC(2026, 0, 6, hour, minute, second);

describe("teenPlanWindowAllowed daytime bounds", () => {
  test("a slot ending after 19:00 by seconds is not allowed", () => {
    expect(teenPlanWindowAllowed(slot(at(18, 59, 30), 1), "UTC")).toBe(false);
    expect(teenPlanWindowAllowed(slot(at(18, 30, 30), 30), "UTC")).toBe(false);
  });
  test("slots inside 10:00 to 19:00 stay allowed", () => {
    expect(teenPlanWindowAllowed(slot(at(18, 0, 30), 59.5), "UTC")).toBe(true);
    expect(teenPlanWindowAllowed(slot(at(18, 0), 60), "UTC")).toBe(true);
    expect(teenPlanWindowAllowed(slot(at(10, 0, 30), 30), "UTC")).toBe(true);
    expect(teenPlanWindowAllowed(slot(at(9, 59, 30), 30), "UTC")).toBe(false);
  });
});
