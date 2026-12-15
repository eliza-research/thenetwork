import { expect, test } from "vitest";
import { parseNaturalGigIntent } from "../src/gigs.ts";

test("subject-modified tutoring reads as a gig offering like bare tutoring", () => {
  for (const phrase of [
    "Offering math tutoring in Brooklyn",
    "Offering math lessons in Brooklyn",
    "Available for math tutoring this weekend",
    "Available for Spanish lessons this weekend",
    "I'm a math tutor booking new students",
    "I'm a Spanish tutor available for sessions",
  ]) {
    expect(parseNaturalGigIntent(phrase), phrase).toMatchObject({
      side: "offering",
      category: "tutoring",
    });
  }
  // Bare forms already worked and still do.
  expect(parseNaturalGigIntent("Offering tutoring in Brooklyn")).toMatchObject({ side: "offering" });
  expect(parseNaturalGigIntent("I'm a tutor booking new students")).toMatchObject({ side: "offering" });
});

test("seeking a tutor or merely naming the job is not an offering", () => {
  expect(parseNaturalGigIntent("I need a math tutor")).toBeUndefined();
  expect(parseNaturalGigIntent("Looking for math tutoring")).toBeUndefined();
  expect(parseNaturalGigIntent("I'm a math tutor")).toBeUndefined();
  expect(parseNaturalGigIntent("I teach math at a school")).toBeUndefined();
});
