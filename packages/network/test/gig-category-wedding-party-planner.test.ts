import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a wedding or party planner gig reads as event_staff like a bartender or caterer gig", () => {
  expect(parseGigPosting("post a gig: need a wedding planner in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a party planner in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a caterer in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("counted wedding and party planners read as slots, digit or spelled", () => {
  expect(parseGigPosting("post a gig: need 2 wedding planners in Brooklyn, $50/hr"))
    .toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need two party planners in Brooklyn, $50/hr"))
    .toMatchObject({ category: "event_staff", slots: 2 });
});

test("a bare need for a wedding or party planner reaches gig intake like a bartender", () => {
  expect(isGigCommand("need a wedding planner in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a party planner in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a bartender in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need a wedding planner?")).toBe(false);
});

test("other planners and refused planners do not read as event_staff", () => {
  expect(parseGigPosting("post a gig: need a financial planner in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a wedding plannerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not a wedding planner"))
    .toMatchObject({ category: "tutoring", slots: 2 });
});
