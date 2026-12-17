import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a hurdy-gurdyist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a hurdy-gurdyist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a hurdy gurdyist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a hurdy-gurdy player in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 hurdy-gurdy players in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("hurdy-gurdyists are counted, started, and refused like other gig roles", () => {
  expect(parseGigPosting("post a gig: need 2 hurdy-gurdyists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two hurdy-gurdy players in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(isGigCommand("need a hurdy-gurdyist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a hurdy-gurdy player in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 hurdy-gurdyists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need a tutor, not a hurdy-gurdyist")).toMatchObject({ category: "tutoring" });
  expect(parseGigPosting("post a gig: no hurdy-gurdyists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no hurdy-gurdy players needed").category).toBeUndefined();
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
});
