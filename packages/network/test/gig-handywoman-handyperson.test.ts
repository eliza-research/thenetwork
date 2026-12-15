import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a handywoman or handyperson gig reads like a handyman gig", () => {
  expect(isGigCommand("need a handywoman in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a handyperson in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need a handywoman in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a handyperson in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a handyman in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("a stated handywomen or handypeople count reads as slots, digit or spelled", () => {
  expect(isGigCommand("need 2 handywomen in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need 2 handywomen in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "labor_moving" });
  expect(parseGigPosting("need two handywomen in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("need two handypeople in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("need 2 handymen in Brooklyn, $50/hr").slots).toBe(2);
});

test("a handywoman or handyperson offering reads as a gig offering", () => {
  expect(parseNaturalGigIntent("I'm a handywoman offering repairs in Brooklyn")).toMatchObject({ side: "offering", category: "labor_moving" });
  expect(parseNaturalGigIntent("I'm a handyperson offering repairs in Brooklyn")).toMatchObject({ side: "offering", category: "labor_moving" });
  expect(parseNaturalGigIntent("offering handywoman services in Brooklyn")).toMatchObject({ side: "offering", category: "labor_moving" });
  expect(parseNaturalGigIntent("available for handywoman work in Brooklyn")).toMatchObject({ side: "offering", category: "labor_moving" });
});

test("questions, refused roles, and lookalikes stay unchanged", () => {
  expect(isGigCommand("Do you need a handywoman?")).toBe(false);
  expect(isGigCommand("need two handywomen in Brooklyn?")).toBe(false);
  expect(parseGigPosting("post a gig: need a photographer in Brooklyn, $50/hr, not a handywoman").category).toBe("photography");
  expect(isGigCommand("need a handywomanly assistant in Brooklyn, $50/hr")).toBe(false);
  expect(parseGigPosting("post a gig: need a handywomanly assistant in Brooklyn, $50/hr").category).not.toBe("labor_moving");
});
