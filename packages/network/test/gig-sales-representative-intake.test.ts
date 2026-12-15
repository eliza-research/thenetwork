import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a sales representative gig reaches gig intake like other ops roles", () => {
  const one = "need a sales representative in Brooklyn, $50/hr";
  expect(isGigCommand(one)).toBe(true);
  expect(parseGigPosting(one)).toMatchObject({
    title: "sales representative", category: "writing_ops", skills: ["sales"],
  });
  expect(isGigCommand("need a sales rep in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a salesperson in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need a salesperson in Brooklyn, $50/hr"))
    .toMatchObject({ category: "writing_ops", skills: ["sales"] });
});

test("counted sales roles read as slots, digit or spelled", () => {
  expect(isGigCommand("need 2 sales representatives in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need 2 sales representatives in Brooklyn, $50/hr"))
    .toMatchObject({ slots: 2, category: "writing_ops", skills: ["sales"] });
  expect(isGigCommand("need two sales reps in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need two sales reps in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need 3 salespeople in Brooklyn, $50/hr"))
    .toMatchObject({ slots: 3, category: "writing_ops", skills: ["sales"] });
});

test("a sales representative offering services reads as a gig offerer", () => {
  expect(parseNaturalGigIntent("I'm a sales representative offering prospecting help"))
    .toMatchObject({ side: "offering", category: "writing_ops", skills: ["sales"] });
  expect(parseNaturalGigIntent("I'm a sales rep taking clients for outreach"))
    .toMatchObject({ side: "offering", category: "writing_ops", skills: ["sales"] });
});

test("questions, lookalikes, and refused sales roles do not start a sales gig", () => {
  expect(isGigCommand("Do you need a sales representative?")).toBe(false);
  expect(isGigCommand("need a sales representativex in Brooklyn, $50/hr")).toBe(false);
  expect(parseGigPosting("post a gig: need a sales representativex in Brooklyn, $50/hr").category)
    .toBeUndefined();
  const refused = parseGigPosting("post a gig: need a photographer, not 2 sales reps, in Brooklyn, $50/hr");
  expect(refused).toMatchObject({ category: "photography", skills: ["photography"] });
  expect(refused.slots).toBeUndefined();
});
