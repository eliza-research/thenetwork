import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a basketmaker gig reads as creative like an illustrator or floral gig", () => {
  expect(parseGigPosting("post a gig: need a basketmaker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 basketmakers, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a basket maker, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need basketmaking help, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need an illustrator, $50/hr").category).toBe("creative");
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a mural painter in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a bookseller, $50/hr").category).toBeUndefined();
});
