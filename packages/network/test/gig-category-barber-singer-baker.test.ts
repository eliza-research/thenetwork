import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: need a " + role + " in Brooklyn, $50/hr");

test("a barber, singer, or baker gig reads in its category", () => {
  expect(gig("barber").category).toBe("creative");
  expect(gig("singer").category).toBe("creative");
  expect(gig("baker").category).toBe("event_staff");
});

test("existing gig categories are unchanged", () => {
  expect(gig("bartender").category).toBe("event_staff");
  expect(gig("stylist").category).toBe("creative");
  expect(gig("musician").category).toBe("creative");
  expect(gig("photographer").category).toBe("photography");
  expect(parseGigPosting("post a gig: need a photographer in Brooklyn, $50/hr, barbershop quartet").category).toBe("photography");
});
