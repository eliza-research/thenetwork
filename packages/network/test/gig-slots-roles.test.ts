import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a stated count of a gig role reads as slots, digit or spelled", () => {
  expect(parseGigPosting("post a gig: need 2 photographers in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two photographers in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need 3 designers, $50/hr remote").slots).toBe(3);
  expect(parseGigPosting("post a gig: need two tutors in Brooklyn, $40/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need 2 handymen in Brooklyn, $50/hr").slots).toBe(2);
});

test("role counts reach the same gig intake as mover counts", () => {
  expect(isGigCommand("need 2 photographers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two photographers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need two photographers?")).toBe(false);
  expect(parseGigPosting("post a gig: need 2 movers in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need a photographer in Brooklyn, $50/hr").slots).toBeUndefined();
});

test("counted roles retain their matching category and skills", () => {
  const photo = "need two freelance photographers in Brooklyn, $50/hr";
  expect(isGigCommand(photo)).toBe(true);
  expect(parseGigPosting(photo)).toMatchObject({ slots: 2, category: "photography", skills: ["photography"] });
  expect(parseGigPosting("need 3 designers, remote, $75/hr")).toMatchObject({
    slots: 3, category: "dev_design", skills: ["design"], mode: "remote",
  });
  expect(parseGigPosting("need 2 handymen in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "labor_moving" });
  expect(isGigCommand("need two event staff in Brooklyn")).toBe(true);
  expect(parseGigPosting("need two event staff in Brooklyn")).toMatchObject({ slots: 2, category: "event_staff" });
});

test("a role price is not a headcount and uncounted server requests keep their routing", () => {
  expect(parseGigPosting("post a gig: $75 photographer in Brooklyn").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: $ 75 photographer in Brooklyn").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: 2.5 photographers in Brooklyn").slots).toBeUndefined();
  expect(isGigCommand("need a server for my website")).toBe(false);
});
