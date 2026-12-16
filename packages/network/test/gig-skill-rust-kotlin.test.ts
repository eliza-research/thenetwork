import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("rust and kotlin read as gig skills like python", () => {
  expect(gig("rust developer")).toMatchObject({ category: "dev_design", skills: ["rust"] });
  expect(gig("kotlin developer").skills).toEqual(["kotlin"]);
  expect(gig("rust and kotlin developer").skills).toEqual(["rust", "kotlin"]);
  expect(gig("rust engineer")).toMatchObject({ category: "dev_design", skills: ["rust"] });
  expect(gig("kotlin engineer")).toMatchObject({ category: "dev_design", skills: ["kotlin"] });
});

test("existing gig skills are unchanged", () => {
  expect(gig("react developer").skills).toEqual(["react"]);
  expect(gig("python developer").skills).toEqual(["python"]);
  expect(parseGigPosting("post a gig: need a photographer in Brooklyn, $50/hr, rustic cabin").skills).toEqual(["photography"]);
});
