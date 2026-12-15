import { expect, test } from "vitest";
import { gigSlotAnswer, isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a chimney sweep gig reads as labor_moving like a handyman gig", () => {
  const singular = "need a chimney sweep in Brooklyn, $50/hr";
  expect(isGigCommand(singular)).toBe(true);
  expect(parseGigPosting(singular)).toMatchObject({
    title: "chimney sweep", category: "labor_moving", skills: ["chimney_sweeping"],
  });
  expect(parseGigPosting(singular).slots).toBeUndefined();
});

test("counted chimney sweeps read as gig slots, digit or spelled", () => {
  for (const text of [
    "need 2 chimney sweeps in Brooklyn, $50/hr",
    "need two chimney sweeps in Brooklyn, $50/hr",
    "post a gig: need 2 chimney sweeps in Brooklyn, $50/hr",
  ]) {
    expect(isGigCommand(text)).toBe(true);
    expect(parseGigPosting(text)).toMatchObject({
      slots: 2, category: "labor_moving", skills: ["chimney_sweeping"],
    });
  }
  expect(gigSlotAnswer("two chimney sweeps")).toBe(2);
});

test("a chimney sweep offering work reads as a gig offering", () => {
  expect(parseNaturalGigIntent("I'm a chimney sweep offering chimney sweeping in Brooklyn")).toMatchObject({
    side: "offering", category: "labor_moving", skills: ["chimney_sweeping"],
  });
  expect(parseNaturalGigIntent("offering chimney sweeping in Brooklyn")).toMatchObject({
    side: "offering", category: "labor_moving", skills: ["chimney_sweeping"],
  });
});

test("lookalike, refused, and question chimney sweep mentions do not open a gig", () => {
  expect(isGigCommand("need a chimney sweeper in Brooklyn, $50/hr")).toBe(false);
  expect(parseGigPosting("need 2 chimney sweepers in Brooklyn, $50/hr").slots).toBeUndefined();
  expect(isGigCommand("Do you need 2 chimney sweeps?")).toBe(false);
  const refused = parseGigPosting("post a gig: no need for 2 chimney sweeps in Brooklyn, $50/hr");
  expect(refused.slots).toBeUndefined();
  expect(refused.skills).toBeUndefined();
  expect(parseGigPosting(
    "post a gig: not looking for 2 chimney sweeps, need 2 plumbers in Brooklyn, $50/hr",
  )).toMatchObject({ title: "plumbers", slots: 2 });
});
