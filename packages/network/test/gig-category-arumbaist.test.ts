import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("an arumbaist gig reads as creative like other performer gigs", () => {
  expect(parseGigPosting("post a gig: need an arumbaist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 arumbaists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need an arumba player in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 arumba players in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
});

test("a bare arumba or an arumbaist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need an arumba in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need an arumbaistx in Brooklyn, $50/hr").category).toBeUndefined();
});
