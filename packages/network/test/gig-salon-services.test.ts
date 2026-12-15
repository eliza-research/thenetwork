import { expect, test } from "vitest";
import { classify } from "../src/classify.ts";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("salon professional gigs read as creative like a stylist gig", () => {
  expect(parseGigPosting("post a gig: need an esthetician in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a cosmetologist for facials, $80 fixed").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a beautician in Brooklyn, $50/hr").category).toBe("creative");
});

test("salon professionals are recognised as offering a local service", () => {
  for (const phrase of [
    "I'm an esthetician offering facials",
    "I'm a cosmetologist offering facials",
    "I'm a beautician offering facials",
  ]) {
    expect(parseNaturalGigIntent(phrase), phrase).toMatchObject({ side: "offering", category: "creative" });
    expect(classify(phrase).desireId, phrase).toBe("offer_local_service");
  }
});

test("counted and singular salon roles start a gig with slots", () => {
  expect(isGigCommand("need a beautician")).toBe(true);
  expect(isGigCommand("need an esthetician")).toBe(true);
  expect(parseGigPosting("need 2 estheticians $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("need 2 cosmetologists $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(isGigCommand("Do you need two estheticians?")).toBe(false);
});

test("a salon chair (furniture) does not become a beauty gig", () => {
  expect(parseGigPosting("post a gig: need a salon chair delivered, $50 fixed").category).toBeUndefined();
});
