import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("javascript reads as a gig skill like typescript and react", () => {
  expect(parseGigPosting("post a gig: javascript developer in Brooklyn, $50/hr")).toMatchObject({ category: "dev_design", skills: ["javascript"] });
  expect(parseGigPosting("post a gig: react and javascript developer in Brooklyn, $50/hr").skills).toEqual(["react", "javascript"]);
});

test("existing gig skills are unchanged", () => {
  expect(parseGigPosting("post a gig: typescript developer in Brooklyn, $50/hr").skills).toEqual(["typescript"]);
  expect(parseGigPosting("post a gig: react developer in Brooklyn, $50/hr").skills).toEqual(["react"]);
  expect(parseGigPosting("post a gig: need a photographer in Brooklyn, $50/hr").skills).toEqual(["photography"]);
});
