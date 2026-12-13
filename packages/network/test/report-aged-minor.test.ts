import { describe, expect, test } from "vitest";
import { otherAgeStated } from "../src/reports.ts";
describe("otherAgeStated aged phrasing", () => {
  test("aged/age prefixes still report a minor age", () => {
    expect(otherAgeStated("my date is aged 17")).toBe(17);
    expect(otherAgeStated("she is age 16")).toBe(16);
    expect(otherAgeStated("my date is 17")).toBe(17);
    expect(otherAgeStated("my date is aged 25")).toBeUndefined();
  });
});
