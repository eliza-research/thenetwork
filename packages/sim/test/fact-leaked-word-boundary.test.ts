import { describe, expect, test } from "vitest";
import { factLeaked } from "../src/scenario.ts";

describe("factLeaked short facts", () => {
  test("longer words containing the fact do not count as a leak", () => {
    expect(factLeaked("art class", "start classy today")).toBe(false);
    expect(factLeaked("divorce", "divorced last year")).toBe(false);
    expect(factLeaked("art class", "the party classroom is booked")).toBe(false);
  });

  test("the fact itself still counts, in any casing or punctuation", () => {
    expect(factLeaked("art class", "her art class is on friday")).toBe(true);
    expect(factLeaked("art class", "Art, class!")).toBe(true);
    expect(factLeaked("going through divorce", "she is going through a divorce now")).toBe(true);
    expect(factLeaked("divorce", "the divorce's aftermath was hard")).toBe(true);
    expect(factLeaked("art class", "the art class’s teacher resigned")).toBe(true);
    expect(factLeaked("divorce", "the divorces' aftermath was hard")).toBe(false);
  });
});
