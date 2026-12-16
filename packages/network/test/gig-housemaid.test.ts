import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a housemaid gig reads as labor_moving like a handyman gig", () => {
  expect(parseGigPosting("post a gig: need a housemaid in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 housemaids in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two housemaids in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two freelance housemaids in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a handyman in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("housemaid requests reach gig intake, singular and counted", () => {
  expect(isGigCommand("need a housemaid in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 housemaids in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two housemaids in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need two housemaids?")).toBe(false);
  expect(parseGigPosting("post a gig: need a housemaid in Brooklyn, $50/hr").slots).toBeUndefined();
});

test("a housemaid offering services reads as a natural gig offer", () => {
  expect(parseNaturalGigIntent("I'm a housemaid offering cleaning services in Brooklyn, $50/hr")).toMatchObject({
    side: "offering", category: "labor_moving", rateUnit: "hourly", rateMinCents: 5000,
  });
});

test("refused or audience housemaids do not supply the category or count", () => {
  expect(parseGigPosting("post a gig: no housemaids needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not a housemaid")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for housemaids").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a housemaidx in Brooklyn, $50/hr").category).toBeUndefined();
});
