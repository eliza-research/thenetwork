import { describe, expect, test } from "vitest";
import { agesStated } from "../src/classify.ts";

describe("agesStated fractional under-13", () => {
  test("a loose month reading under 13 supplies no age, matching relayMinorAge", () => {
    expect(agesStated("i'm 12 and 11 months")).toEqual({});
    expect(agesStated("i'm 12 and 11 months", { directOnly: true })).toEqual({});
    expect(agesStated("i'm 12 and 11 months old")).toEqual({ age: 12, oldest: 12, explicit: 12 });
  });

  test("a joinable fractional with trailing unit words supplies no age", () => {
    expect(agesStated("i'm 17.5 feet")).toEqual({});
  });
});
