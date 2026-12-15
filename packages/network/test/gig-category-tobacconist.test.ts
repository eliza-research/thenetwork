import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a tobacconist gig reads as event_staff like a bartender or server gig", () => {
  expect(parseGigPosting("post a gig: need a tobacconist in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 tobacconists in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a server in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("bare tobacco or a tobacconist lookalike does not read as event_staff", () => {
  expect(parseGigPosting("post a gig: need tobacco in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a tobacconistx in Brooklyn, $50/hr").category).toBeUndefined();
});
