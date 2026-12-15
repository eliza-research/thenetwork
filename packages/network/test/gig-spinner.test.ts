import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a spinner gig reads as creative like a stylist or floral gig", () => {
  expect(parseGigPosting("post a gig: need a spinner in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 spinners in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two spinners in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two freelance spinners in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a stylist in Brooklyn, $50/hr").category).toBe("creative");
});

test("spinner requests reach gig intake, singular and counted", () => {
  expect(isGigCommand("need a spinner in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 spinners in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two spinners in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need two spinners?")).toBe(false);
  expect(parseGigPosting("post a gig: need a spinner in Brooklyn, $50/hr").slots).toBeUndefined();
});

test("a spinner offering services reads as a natural gig offer", () => {
  expect(parseNaturalGigIntent("I'm a spinner offering handspun yarn in Brooklyn, $50/hr")).toMatchObject({
    side: "offering", category: "creative", rateUnit: "hourly", rateMinCents: 5000,
  });
});

test("refused or audience spinners do not supply the category or count", () => {
  expect(parseGigPosting("post a gig: no spinners needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not a spinner")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for spinners").category).toBe("tutoring");
});
