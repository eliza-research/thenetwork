import { expect, test } from "vitest";
import { parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a trainer gig reads as tutoring like a coach gig", () => {
  expect(parseGigPosting("post a gig: need a trainer in Brooklyn, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a personal trainer in Brooklyn, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need 2 trainers in Brooklyn, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a coach in Brooklyn, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("a trainer offering sessions keeps the tutoring category", () => {
  expect(parseNaturalGigIntent("I'm a trainer offering sessions in Brooklyn, $50/hr")).toMatchObject({
    side: "offering",
    category: "tutoring",
  });
});

test("a training gig reads as tutoring and a dog trainer gig does not", () => {
  expect(parseGigPosting("post a gig: need personal training in Brooklyn, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a dog trainer in Brooklyn, $50/hr").category).not.toBe("tutoring");
});
