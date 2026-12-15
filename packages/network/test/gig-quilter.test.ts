import { expect, test } from "vitest";
import { classify } from "../src/classify.ts";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a quilter gig starts intake like a tailor/stylist gig", () => {
  expect(isGigCommand("need a quilter in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 quilters in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two quilters in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need a quilter?")).toBe(false);
});

test("counted quilter roles read as slots with the creative category", () => {
  expect(parseGigPosting("post a gig: need 2 quilters in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two quilters in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("need a quilter in Brooklyn, $50/hr")).toMatchObject({ category: "creative" });
  expect(parseGigPosting("need 2 quilters in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "creative" });
});

test("a quilter offering services reads as a natural gig offering", () => {
  expect(parseNaturalGigIntent("I'm a quilter offering handmade quilts")).toMatchObject({
    side: "offering",
    category: "creative",
  });
  expect(classify("I'm a quilter offering handmade quilts").desireId).toBe("offer_local_service");
});
