import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("angular, wordpress, and seo read as gig skills like react", () => {
  expect(gig("angular developer")).toMatchObject({ category: "dev_design", skills: ["angular"] });
  expect(gig("wordpress developer").skills).toEqual(["wordpress"]);
  expect(gig("seo developer").skills).toEqual(["seo"]);
  expect(gig("angular and seo developer").skills).toEqual(["angular", "seo"]);
});

test("existing gig skills are unchanged", () => {
  expect(gig("react developer").skills).toEqual(["react"]);
  expect(gig("python developer").skills).toEqual(["python"]);
  expect(parseGigPosting("post a gig: need a photographer in Brooklyn, $50/hr, seoul food").skills).toEqual(["photography"]);
});
