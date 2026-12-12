import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("java reads as a gig skill like python and typescript", () => {
  expect(parseGigPosting("post a gig: java developer in Brooklyn, $50/hr")).toMatchObject({ category: "dev_design", skills: ["java"] });
  expect(parseGigPosting("post a gig: java and python developer in Brooklyn, $50/hr").skills).toEqual(["python", "java"]);
});

test("existing gig skills are unchanged", () => {
  expect(parseGigPosting("post a gig: python developer in Brooklyn, $50/hr").skills).toEqual(["python"]);
  expect(parseGigPosting("post a gig: typescript developer in Brooklyn, $50/hr").skills).toEqual(["typescript"]);
  expect(parseGigPosting("post a gig: javascript developer in Brooklyn, $50/hr").skills ?? []).not.toContain("java");
});
