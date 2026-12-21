import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
const row = (tags: unknown) => ({ type: "availability_stated", at: 0, payload: { tags } }) as never;
describe("availability detail tags in event lines", () => {
  test("malformed or blank tags are not stated in the detail", () => {
    expect(describeEvent(row([{}, ["evening:Tue"], 7, "  "])).detail?.tags).toBeUndefined();
  });
  test("well-formed tags still read in the detail", () => {
    expect(describeEvent(row(["evening:Tue", {}, "weekends"])).detail?.tags).toBe("evening:Tue,weekends");
  });
});
