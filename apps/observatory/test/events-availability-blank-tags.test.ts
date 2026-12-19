import { expect, test } from "vitest";
import { describe } from "../src/events.ts";

const stated = (tags: unknown) => describe({ type: "availability_stated", at: 0, payload: { tags } } as never).text;

test("stated availability drops blank tags and reads the rest as words", () => {
  expect(stated(["", "  ", ":Tue", "late_evening:Wed", "evening:"])).toBe("Stated availability for 7 days: Tue, Wed late evening, evening");
  expect(stated([" : ", ""])).toBe("Stated availability for 7 days: none read");
  expect(stated(["evening:Tue"])).toBe("Stated availability for 7 days: Tue evening");
});
