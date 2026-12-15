import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a graphic designer gig reads as creative like graphic design", () => {
  expect(parseGigPosting("post a gig: need a graphic designer in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 graphic designers in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need graphic design in Brooklyn, $50/hr").category).toBe("creative");
});

test("a plain designer stays dev_design and a lookalike stays unread", () => {
  expect(parseGigPosting("post a gig: need a designer in Brooklyn, $50/hr").category).toBe("dev_design");
  expect(parseGigPosting("post a gig: need a graphic designerx in Brooklyn, $50/hr").category).toBeUndefined();
});
