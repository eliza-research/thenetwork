import { expect, test } from "vitest";
import { classify } from "../src/classify.ts";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a cartographer gig reads as dev_design like a designer gig, counted or singular", () => {
  expect(isGigCommand("need a cartographer in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 cartographers in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need a cartographer in Brooklyn, $50/hr").category).toBe("dev_design");
  expect(parseGigPosting("post a gig: need 2 cartographers in Brooklyn, $50/hr")).toMatchObject({
    slots: 2, category: "dev_design",
  });
  expect(parseGigPosting("post a gig: need two cartographers, remote, $75/hr")).toMatchObject({
    slots: 2, category: "dev_design",
  });
});

test("a cartographer offering services routes like a designer offering services", () => {
  const phrase = "I'm a cartographer offering custom maps";
  expect(classify(phrase).desireId).toBe("offer_local_service");
  expect(parseNaturalGigIntent(phrase)).toMatchObject({ side: "offering", category: "dev_design" });
});

test("questions and cartographer lookalikes do not start a gig", () => {
  expect(isGigCommand("Do you need a cartographer?")).toBe(false);
  expect(isGigCommand("need a cartographerx in Brooklyn, $50/hr")).toBe(false);
  expect(parseGigPosting("post a gig: need a cartographerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseNaturalGigIntent("I'm a cartographerx offering custom maps")).toBeUndefined();
});
