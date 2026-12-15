import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("an upholsterer gig reads like a handyman gig", () => {
  expect(isGigCommand("i need an upholsterer in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("i need an upholsterer in Brooklyn, $50/hr")).toMatchObject({
    category: "labor_moving", skills: ["upholstery"],
  });
  expect(isGigCommand("i need a handyman in Brooklyn, $50/hr")).toBe(true);
});

test("a stated upholsterer count reads as slots, digit or spelled", () => {
  expect(isGigCommand("need 2 upholsterers in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need 2 upholsterers in Brooklyn, $50/hr")).toMatchObject({
    slots: 2, category: "labor_moving", skills: ["upholstery"],
  });
  expect(isGigCommand("need two upholsterers in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need two upholsterers in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("need 2 plumbers in Brooklyn, $50/hr").slots).toBe(2);
});

test("an upholsterer offering work reads as a gig offering", () => {
  expect(parseNaturalGigIntent("i'm an upholsterer offering reupholstery in Brooklyn, $50/hr")).toMatchObject({
    side: "offering", category: "labor_moving", skills: ["upholstery"],
  });
});

test("questions, refusals and lookalikes stay out", () => {
  expect(isGigCommand("do you need an upholsterer?")).toBe(false);
  expect(isGigCommand("i need an upholstered sofa in Brooklyn")).toBe(false);
  expect(parseGigPosting("post a gig: need an upholstered sofa in Brooklyn, $50/hr").category).toBeUndefined();
  const refused = parseGigPosting("post a gig: need 2 movers, no upholsterers, in Brooklyn, $50/hr");
  expect(refused.slots).toBe(2);
  expect(refused.skills ?? []).not.toContain("upholstery");
});
