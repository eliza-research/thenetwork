import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
const row = (tags: unknown) => ({ type: "availability_stated", at: 0, payload: { tags } }) as never;
describe("availability tags in event lines", () => {
  test("the same availability tag listed twice is stated once", () => {
    const e = describeEvent(row(["evening:Tue", "evening:Tue", "weekends"]));
    expect(e.text).toBe("Stated availability for 7 days: Tue evening, weekends");
    expect(e.detail?.tags).toBe("evening:Tue,weekends");
  });
});
