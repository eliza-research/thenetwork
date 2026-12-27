import { describe, expect, test } from "vitest";
import { namesAny } from "../src/sources/real.ts";

describe("namesAny whole-word matching with non-ASCII names", () => {
  test("matches an accented name as a whole word", () => {
    expect(namesAny("Your plan with José is confirmed.", ["José"])).toBe(true);
    expect(namesAny("Émile will be there.", ["Émile"])).toBe(true);
  });

  test("does not match a name that is only part of a longer name", () => {
    expect(namesAny("Joséphine will be there.", ["José"])).toBe(false);
    expect(namesAny("Émileigh will be there.", ["Émile"])).toBe(false);
  });

  test("keeps ASCII behavior", () => {
    expect(namesAny("Maya will be there.", ["Maya"])).toBe(true);
    expect(namesAny("Mayabelle will be there.", ["Maya"])).toBe(false);
  });
});
