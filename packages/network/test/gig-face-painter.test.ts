import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a face painter gig reaches intake as creative, singular or counted", () => {
  expect(isGigCommand("need a face painter in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need a face painter in Brooklyn, $50/hr")).toMatchObject({
    title: "face painter", category: "creative", skills: ["face_painting"],
  });
  expect(parseGigPosting("need a face painter in Brooklyn, $50/hr").slots).toBeUndefined();
  expect(isGigCommand("need 2 face painters in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need 2 face painters in Brooklyn, $50/hr")).toMatchObject({
    slots: 2, category: "creative", skills: ["face_painting"],
  });
  expect(isGigCommand("need two face painters in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need two face painters in Brooklyn, $50/hr").slots).toBe(2);
});

test("face painting offered as a service reads as a gig offering", () => {
  expect(parseNaturalGigIntent("I'm a face painter offering face painting in Brooklyn")).toMatchObject({
    side: "offering", category: "creative", skills: ["face_painting"],
  });
  expect(parseNaturalGigIntent("offering face painting in Brooklyn")?.side).toBe("offering");
  expect(parseNaturalGigIntent("available for face painting in Brooklyn")?.side).toBe("offering");
});

test("questions, refused counts, products, and house painters are unchanged", () => {
  expect(isGigCommand("Do you need a face painter?")).toBe(false);
  expect(parseGigPosting("post a gig: need 2 photographers, not 3 face painters, $50/hr").slots).toBe(2);
  expect(isGigCommand("need face paint for a party")).toBe(false);
  expect(parseGigPosting("need face paint for a party").category).toBeUndefined();
  expect(parseGigPosting("need 2 painters in Brooklyn, $50/hr")).toMatchObject({
    slots: 2, category: "labor_moving",
  });
});
