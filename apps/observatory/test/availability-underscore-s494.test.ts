import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
const row = (tags: unknown) => ({ type: "availability_stated", at: 0, payload: { tags } }) as never;
describe("availability tags in event lines", () => {
  test("a multi-word part of day is stated as words, not its raw tag", () => {
    const e = describeEvent(row(["late_evening:Tue", "early_morning:Wed"]));
    expect(e.text).toBe("Stated availability for 7 days: Tue late evening, Wed early morning");
  });
});
