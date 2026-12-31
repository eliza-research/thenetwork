// spec/staffPermissions.md, "Story: See only the detail my role permits"
// The minor-contact count exempts a teen notice only when it names nobody else
// (sources/real.ts teenNoticeNamesNobody / teenScopeNoticeAt). A first name whose
// first or last letter is not ASCII must still count as named.
import { describe, expect, test } from "vitest";
import { namesAny } from "../src/sources/real.ts";

describe("namesAny (teen notice name check)", () => {
  test("a name ending or starting with a non-ASCII letter is still named", () => {
    expect(namesAny("Your plan with José is confirmed.", ["José"])).toBe(true);
    expect(namesAny("Émile will be there.", ["Émile"])).toBe(true);
    expect(namesAny("see you, josé!", ["José"])).toBe(true);
  });

  test("a name inside a longer word is not named", () => {
    expect(namesAny("banana bread for everyone", ["Ana"])).toBe(false);
    expect(namesAny("Joséphine will be there.", ["José"])).toBe(false);
    expect(namesAny("Émilien will be there.", ["Émile"])).toBe(false);
  });

  test("plain ASCII names keep working", () => {
    expect(namesAny("Your plan with Ana is confirmed.", ["Ana", "Ben"])).toBe(true);
    expect(namesAny("Your plan is confirmed.", ["Ana", "Ben"])).toBe(false);
  });
});
