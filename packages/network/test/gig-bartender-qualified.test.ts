import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a qualified bartender gig reaches intake like a plain bartender gig", () => {
  for (const request of [
    "need a head bartender in Brooklyn, $40/hr",
    "looking for a cocktail bartender in Brooklyn, $40/hr",
    "seeking an experienced bartender in Brooklyn, $40/hr",
    "need a licensed bartender in Brooklyn, $40/hr",
    "need a freelance head bartender in Brooklyn, $40/hr",
  ]) {
    expect(isGigCommand(request)).toBe(true);
    expect(parseGigPosting(request)).toMatchObject({ category: "event_staff", skills: ["bartending"] });
  }
  expect(parseGigPosting("need a head bartender in Brooklyn, $40/hr").title).toBe("head bartender");
});

test("counted qualified bartenders keep their slots, category, and skill", () => {
  for (const request of [
    "need 2 head bartenders in Brooklyn, $40/hr",
    "need two head bartenders in Brooklyn, $40/hr",
    "need 2 lead bartenders in Brooklyn, $40/hr",
    "need two mobile bartenders in Brooklyn, $40/hr",
    "need 2 event bartenders in Brooklyn, $40/hr",
    "post a gig: 2 head bartenders in Brooklyn, $40/hr",
  ]) {
    expect(isGigCommand(request)).toBe(true);
    expect(parseGigPosting(request)).toMatchObject({ category: "event_staff", slots: 2, skills: ["bartending"] });
  }
});

test("a refused qualified bartender does not leak into the requested gig", () => {
  expect(parseGigPosting("need a tutor, not a head bartender, in Brooklyn, $40/hr"))
    .toMatchObject({ title: "tutor", category: "tutoring", skills: ["tutoring"] });
  expect(parseGigPosting("need a tutor, not 2 head bartenders, in Brooklyn, $40/hr").slots).toBeUndefined();
});

test("qualified bartender questions and lookalikes do not start a gig", () => {
  expect(isGigCommand("need a head bartender?")).toBe(false);
  expect(isGigCommand("Do you need a head bartender?")).toBe(false);
  expect(isGigCommand("need a head bartenderx in Brooklyn, $40/hr")).toBe(false);
  expect(isGigCommand("need a headline bartender in Brooklyn, $40/hr")).toBe(false);
});
