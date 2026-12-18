import { describe, expect, test } from "vitest";
import { otherAgeStated } from "../src/reports.ts";

describe("otherAgeStated turning tails", () => {
  test("a current minor age before a turning tail is read", () => {
    expect(otherAgeStated("she is 16 turning 17 tomorrow")).toBe(16);
    expect(otherAgeStated("he is 17 turning 18 next week")).toBe(17);
    expect(otherAgeStated("she is 16 years old turning 17 tomorrow")).toBe(16);
    expect(otherAgeStated("she is sixteen turning seventeen tomorrow")).toBe(16);
  });

  test("adult and comma forms keep their current reading", () => {
    expect(otherAgeStated("he is 18 turning 19 tomorrow")).toBeUndefined();
    expect(otherAgeStated("my date is 17, turning 18 tomorrow")).toBe(17);
    expect(otherAgeStated("my date is 25")).toBeUndefined();
  });
});
