import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";

const row = (attendance: Record<string, unknown>) =>
  ({ type: "interaction_occurred", at: 0, payload: { attendance } }) as never;

describe("interaction_occurred showed count", () => {
  test("only a recorded true counts as showed", () => {
    const event = describeEvent(row({ a: { showed: "false" }, b: { showed: 1 }, c: { showed: true } }));
    expect(event.text).toContain("(1 showed)");
  });
  test("recorded trues still count", () => {
    const event = describeEvent(row({ a: { showed: true }, b: { showed: true }, c: { showed: false } }));
    expect(event.text).toContain("(2 showed)");
  });
});
