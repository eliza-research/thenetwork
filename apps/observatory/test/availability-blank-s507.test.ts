import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
const row = (tags: unknown) => ({ type: "availability_stated", at: 0, payload: { tags } }) as never;
describe("blank availability tags in event lines", () => {
  test("a blank tag does not leave a blank entry before a real tag", () => {
    expect(describeEvent(row(["  ", "evening:Tue"])).text).toBe("Stated availability for 7 days: Tue evening");
  });
  test("a blank day or blank part does not pad the entry, and all-blank reads as none read", () => {
    expect(describeEvent(row(["evening:  "])).text).toBe("Stated availability for 7 days: evening");
    expect(describeEvent(row([":Tue"])).text).toBe("Stated availability for 7 days: Tue");
    expect(describeEvent(row(["  "])).text).toBe("Stated availability for 7 days: none read");
  });
});
