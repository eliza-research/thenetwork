import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";

const row = (tags: unknown) => ({ type: "availability_stated", at: 0, payload: { tags } }) as never;

describe("availability tags in event lines", () => {
  test("malformed tags are dropped, not rendered as fragments or objects", () => {
    expect(describeEvent(row(["evening:Tue", ":Wed", "morning:", "evening:Tue:extra", {}, null, ""])).text)
      .toBe("Stated availability for 7 days: Tue evening");
  });
  test("well-formed tags still read as words", () => {
    expect(describeEvent(row(["evening:Tue", "weekends"])).text)
      .toBe("Stated availability for 7 days: Tue evening, weekends");
    expect(describeEvent(row([":Wed"])).text).toBe("Stated availability for 7 days: none read");
  });
});
