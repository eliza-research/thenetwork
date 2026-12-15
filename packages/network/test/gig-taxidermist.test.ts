import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a taxidermist gig reads as creative like other craft gigs", () => {
  expect(parseGigPosting("post a gig: need a taxidermist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need taxidermy in Brooklyn, $50/hr").category).toBe("creative");
});

test("a stated taxidermist count reads as slots, digit or spelled", () => {
  expect(isGigCommand("need 2 taxidermists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need 2 taxidermists in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "creative" });
  expect(parseGigPosting("need two taxidermists in Brooklyn, $50/hr").slots).toBe(2);
  expect(isGigCommand("Do you need two taxidermists?")).toBe(false);
});

test("a taxidermist offering services reads as an offering, scam cues still blocked", () => {
  expect(parseNaturalGigIntent("I'm a taxidermist offering taxidermy in Brooklyn, $50/hr")).toMatchObject({
    side: "offering", category: "creative",
  });
  expect(parseNaturalGigIntent("I'm a taxidermist offering wire transfer deals")).toBeUndefined();
});
