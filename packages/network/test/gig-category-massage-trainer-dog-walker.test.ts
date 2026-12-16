import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: need a " + role + " in Brooklyn, $50/hr");

test("a massage therapist, personal trainer, or dog walker gig reads in its category", () => {
  expect(gig("massage therapist").category).toBe("creative");
  expect(gig("personal trainer").category).toBe("tutoring");
  expect(gig("dog walker").category).toBe("general_task");
  expect(parseGigPosting("post a gig: need dog walking in Brooklyn, $50/hr").category).toBe("general_task");
  expect(isGigCommand("need a dog walker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for a personal trainer in Brooklyn")).toBe(true);
  expect(isGigCommand("need a massage therapist in Brooklyn")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 dog walkers in Brooklyn, $50/hr")).toMatchObject({ category: "general_task", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 personal trainers in Brooklyn, $50/hr")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 massage therapists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
});

test("existing gig categories are unchanged", () => {
  expect(gig("stylist").category).toBe("creative");
  expect(gig("coach").category).toBe("tutoring");
  expect(gig("mover").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a photographer in Brooklyn, $50/hr, dog walking event").category).toBe("photography");
});
