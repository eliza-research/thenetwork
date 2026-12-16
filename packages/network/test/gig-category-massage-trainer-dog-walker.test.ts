import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: need a " + role + " in Brooklyn, $50/hr");

test("a massage therapist, personal trainer, or dog walker gig reads in its category", () => {
  expect(gig("massage therapist").category).toBe("creative");
  expect(gig("personal trainer").category).toBe("tutoring");
  expect(gig("dog walker").category).toBe("general_task");
  expect(parseGigPosting("post a gig: need dog walking in Brooklyn, $50/hr").category).toBe("general_task");
});

test("existing gig categories are unchanged", () => {
  expect(gig("stylist").category).toBe("creative");
  expect(gig("coach").category).toBe("tutoring");
  expect(gig("mover").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a photographer in Brooklyn, $50/hr, dog walking event").category).toBe("photography");
});
