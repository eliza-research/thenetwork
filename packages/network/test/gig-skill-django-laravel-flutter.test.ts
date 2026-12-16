import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("django, laravel, and flutter read as gig skills like react", () => {
  expect(gig("django developer")).toMatchObject({ category: "dev_design", skills: ["django"] });
  expect(gig("laravel developer").skills).toEqual(["laravel"]);
  expect(gig("flutter developer").skills).toEqual(["flutter"]);
  expect(gig("django and laravel developer").skills).toEqual(["django", "laravel"]);
});

test("existing gig skills are unchanged", () => {
  expect(gig("react developer").skills).toEqual(["react"]);
  expect(gig("python developer").skills).toEqual(["python"]);
  expect(parseGigPosting("post a gig: need a photographer in Brooklyn, $50/hr, djangocon page").skills).toEqual(["photography"]);
});
