import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a junk removal or hauler gig reads as labor_moving like a mover gig", () => {
  expect(isGigCommand("need junk removal in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need junk removal in Brooklyn, $50/hr")).toMatchObject({
    title: "junk removal", category: "labor_moving",
  });
  expect(isGigCommand("need a junk hauler in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need a junk hauler in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(isGigCommand("need hauling in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need hauling in Brooklyn, $50/hr")).toMatchObject({
    title: "hauling", category: "labor_moving",
  });
  expect(parseGigPosting("need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("a stated count of junk haulers reads as slots, digit or spelled", () => {
  expect(isGigCommand("need 2 junk haulers in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need 2 junk haulers in Brooklyn, $50/hr")).toMatchObject({
    slots: 2, category: "labor_moving",
  });
  expect(parseGigPosting("need two junk haulers in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("need 2 haulers in Brooklyn, $50/hr")).toMatchObject({
    slots: 2, category: "labor_moving",
  });
});

test("a junk hauler offering junk removal reads as an offering", () => {
  expect(parseNaturalGigIntent("I'm a junk hauler offering junk removal in Brooklyn")).toMatchObject({
    side: "offering", category: "labor_moving",
  });
  expect(parseNaturalGigIntent("offering junk removal in Brooklyn")?.side).toBe("offering");
  expect(parseNaturalGigIntent("available for junk removal in Brooklyn")?.side).toBe("offering");
});

test("bare junk and questions do not start a gig", () => {
  expect(isGigCommand("need junk in Brooklyn, $50/hr")).toBe(false);
  expect(parseGigPosting("post a gig: need junk in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need junk removal in Brooklyn?")).toBe(false);
  expect(isGigCommand("Do you need junk removal?")).toBe(false);
});
