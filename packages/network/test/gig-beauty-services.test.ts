import { expect, test } from "vitest";
import { classify } from "../src/classify.ts";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("beauty service gigs read as creative like a stylist gig", () => {
  expect(parseGigPosting("post a gig: need a barber for haircuts, $50 fixed").category).toBe("creative");
  expect(parseGigPosting("post a gig: makeup artist for a wedding, $200 fixed").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a hairdresser in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a nail technician in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a stylist in Brooklyn, $50/hr").category).toBe("creative");
});

test("beauty providers are recognised as offering a local service", () => {
  for (const phrase of [
    "I'm a barber offering haircuts",
    "I'm a makeup artist offering makeup",
    "I'm a hairdresser offering haircuts",
    "I'm a nail technician offering manicures",
  ]) {
    expect(parseNaturalGigIntent(phrase), phrase).toMatchObject({ side: "offering", category: "creative" });
    expect(classify(phrase).desireId, phrase).toBe("offer_local_service");
  }
});

test("counted and singular beauty roles start a gig with slots", () => {
  expect(isGigCommand("need a barber")).toBe(true);
  expect(isGigCommand("need a makeup artist")).toBe(true);
  expect(parseGigPosting("need 2 barbers $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("need 2 makeup artists $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(isGigCommand("Do you need two barbers?")).toBe(false);
});

test("bare nails (hardware) does not become a beauty gig", () => {
  expect(parseGigPosting("post a gig: need nails and screws delivered, $50 fixed").category).toBeUndefined();
});
