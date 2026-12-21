import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a stilt walker gig reads as creative like a magician gig", () => {
  expect(parseGigPosting("post a gig: need a stilt walker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a stilt-walker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 stilt walkers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two stilt walkers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need stilt walking in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need stilt-walking in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a stilt performance in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need stilt performances in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need stilt-performance in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need stilt walker work in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need stilt-walker-work in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need stilt walker working in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a magician in Brooklyn, $50/hr").category).toBe("creative");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a stilt walker")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three stilt walkers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no stilt walkers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no stilt walking needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no stilt performance needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no stilt walker work needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not stilt walking")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not stilt-walking").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need 2 tutors, not a stilt performance").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a stilt walkerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need stilt walkingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a stilt in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a stilt performer in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 stilt performers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a stilt artist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: no stilt performers needed").category).toBeUndefined();
  expect(isGigCommand("need a stilt performer in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a stilt walker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a stilt-walker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two stilt walkers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a stilt walker?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
