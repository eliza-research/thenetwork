import { describe, expect, test } from "vitest";
import { explicitlyBusyThisWeek } from "../src/classify.ts";

describe("explicitlyBusyThisWeek swamped/slammed", () => {
  test("swamped and slammed read as busy this week like busy", () => {
    expect(explicitlyBusyThisWeek("i'm busy this week")).toBe(true);
    expect(explicitlyBusyThisWeek("i'm swamped this week")).toBe(true);
    expect(explicitlyBusyThisWeek("slammed this week")).toBe(true);
    expect(explicitlyBusyThisWeek("sorry, i am slammed this week")).toBe(true);
  });
  test("negated and next-week forms stay false", () => {
    expect(explicitlyBusyThisWeek("not swamped this week")).toBe(false);
    expect(explicitlyBusyThisWeek("i'm swamped next week")).toBe(false);
    expect(explicitlyBusyThisWeek("i'm free this week")).toBe(false);
  });
});
