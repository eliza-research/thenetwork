import { describe, expect, test } from "vitest";
import { gigSlotAnswer, isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

describe("weaver gig role", () => {
  test("counted weavers are recognized like sibling trade roles", () => {
    expect(isGigCommand("need 2 weavers")).toBe(true);
    expect(gigSlotAnswer("2 weavers")).toBe(2);
    expect(parseGigPosting("need 2 weavers $50/hr").slots).toBe(2);
    expect(parseGigPosting("need two weavers $50/hr").slots).toBe(2);
  });

  test("a weaver offering services is a natural gig offerer", () => {
    expect(parseNaturalGigIntent("I'm a weaver offering custom textiles")).toMatchObject({
      side: "offering",
    });
  });

  test("similar words and sibling roles are unaffected", () => {
    expect(gigSlotAnswer("2 weaverbirds")).toBeUndefined();
    expect(parseGigPosting("need 2 carpenters $50/hr").slots).toBe(2);
    expect(parseNaturalGigIntent("I'm a tailor offering alterations")).toMatchObject({
      side: "offering",
    });
  });
});
