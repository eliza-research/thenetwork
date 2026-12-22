import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
const row = (edited: unknown) => ({ type: "review_decision", at: 0, payload: { decision: "approve", edited } }) as never;
describe("review edited fields in event detail", () => {
  test("the same edited field listed twice is stated once", () => {
    const e = describeEvent(row(["venue", "venue", "time"]));
    expect(e.detail?.edited).toBe("venue,time");
  });
});
