import { expect, test } from "vitest";
import { classify } from "../src/classify.ts";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a sailmaker gig reads like a tailor gig", () => {
  expect(isGigCommand("need a sailmaker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 sailmakers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two sailmakers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need two sailmakers?")).toBe(false);
  expect(parseGigPosting("post a gig: need 2 sailmakers in Brooklyn, $50/hr")).toMatchObject({
    slots: 2, category: "creative", skills: ["sailmaking"],
  });
  expect(parseGigPosting("post a gig: need a sailmaker, $50/hr").category).toBe("creative");
});

test("a sailmaker offering work reads as a local service offering", () => {
  const phrase = "I'm a sailmaker offering sail repairs";
  expect(parseNaturalGigIntent(phrase)).toMatchObject({
    side: "offering", category: "creative", skills: ["sailmaking"],
  });
  const c = classify(phrase);
  expect(c.kind).toBe("people_request");
  expect(c.desireId).toBe("offer_local_service");
});

test("other gig roles are unchanged", () => {
  expect(isGigCommand("need 2 photographers in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseNaturalGigIntent("I'm a tailor offering alterations")).toMatchObject({ side: "offering" });
});
