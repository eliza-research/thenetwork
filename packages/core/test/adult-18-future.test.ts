import { describe, expect, test } from "vitest";
import { parseAdult18PlusAnswer } from "../src/externalEvents.ts";

describe("18+ screening answer with a future qualifier on 18", () => {
  test("a yes before a future 18 is not a current adult confirmation", () => {
    expect(parseAdult18PlusAnswer("yes, 18 in June")).toBe(false);
    expect(parseAdult18PlusAnswer("yes 18 next month")).toBe(false);
    expect(parseAdult18PlusAnswer("yes, eighteen in June")).toBe(false);
    expect(parseAdult18PlusAnswer("yes, 18 tomorrow")).toBe(false);
    expect(parseAdult18PlusAnswer("sure, 18 next week")).toBe(false);
    expect(parseAdult18PlusAnswer("18 in June")).toBe(false);
    expect(parseAdult18PlusAnswer("yes, 18 years old next month")).toBe(false);
    expect(parseAdult18PlusAnswer("yes, eighteen years old tomorrow")).toBe(false);
    expect(parseAdult18PlusAnswer("yes, 18 in a month")).toBe(false);
    expect(parseAdult18PlusAnswer("yes, 18 years old in a week")).toBe(false);
  });

  test("a current adult answer still confirms", () => {
    expect(parseAdult18PlusAnswer("18")).toBe(true);
    expect(parseAdult18PlusAnswer("i'm 18")).toBe(true);
    expect(parseAdult18PlusAnswer("turned 18 in June")).toBe(true);
    expect(parseAdult18PlusAnswer("yes, turned 18 in June")).toBe(true);
    expect(parseAdult18PlusAnswer("19 next month")).toBe(true);
    expect(parseAdult18PlusAnswer("i'm 18 years old")).toBe(true);
    expect(parseAdult18PlusAnswer("turned 18 years old in June")).toBe(true);
  });
});
