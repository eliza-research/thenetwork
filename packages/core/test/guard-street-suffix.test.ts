import { describe, expect, test } from "vitest";
import { findLeaks } from "../src/guard.ts";

describe("LeakGuard street addresses with less common suffixes", () => {
  test.each([
    "meet at 123 Bedford Highway",
    "meet at 123 Bedford Hwy",
    "meet at 123 Bedford Square",
    "meet at 123 Bedford Alley",
    "meet at 123 Bedford Row",
    "meet at 123 Bedford Crescent",
    "meet at 123 Bedford Walk",
    "meet at 123 Bedford Long Walk",
    "meet at 123 Bedford Trail",
    "meet at 123 Bedford Circle",
    "meet at 123 Bedford Plaza",
    "meet at 123 Bedford Turnpike",
    "meet at 123 Bedford Crossing",
    "meet at 123 Bedford Loop",
    "meet at 123 Bedford Path",
    "meet at 123 Bedford Promenade",
    "meet at 123 Bedford Esplanade",
    "meet at 123 Bedford Causeway",
  ])("blocks a numbered address: %s", text => {
    expect(findLeaks(text)).toContain("contact:street_address");
  });

  test.each([
    "meet at Bedford Square",
    "meet at 123 Bedford",
    "the 123 bus goes down Bedford Highway",
    "7 pm at St. Mary's Park",
    "a 5 minute walk from the station",
    "a 3 mile loop",
    "a 2 hour trail run",
    "a 5 min walk",
    "a 3 block walk from here",
    "a 2 km trail",
    "a 10 minute path through the park",
    "a 5 minute long walk",
    "a 3 mile long loop",
    "a 2 hour long trail",
  ])("keeps non-address mentions clean: %s", text => {
    expect(findLeaks(text)).toEqual([]);
  });
});
