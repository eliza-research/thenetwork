import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("node reads as a gig skill like react and python", () => {
  expect(parseGigPosting("post a gig: node.js developer in Brooklyn, $50/hr")).toMatchObject({ category: "dev_design", skills: ["node"] });
  expect(parseGigPosting("post a gig: nodejs developer in Brooklyn, $50/hr").skills).toEqual(["node"]);
  expect(parseGigPosting("post a gig: node developer in Brooklyn, $50/hr").skills).toEqual(["node"]);
  expect(parseGigPosting("post a gig: node.js and react developer in Brooklyn, $50/hr").skills).toEqual(["react", "node"]);
});

test("existing gig skills are unchanged", () => {
  expect(parseGigPosting("post a gig: react developer in Brooklyn, $50/hr").skills).toEqual(["react"]);
  expect(parseGigPosting("post a gig: python developer in Brooklyn, $50/hr").skills).toEqual(["python"]);
  expect(parseGigPosting("post a gig: lymph node massage in Brooklyn, $50/hr").skills).toBeUndefined();
});
