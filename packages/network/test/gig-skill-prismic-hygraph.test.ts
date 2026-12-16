import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("prismic slices and hygraph schemas read as gig skills like react", () => {
  expect(gig("prismic")).toMatchObject({ category: "dev_design", skills: ["prismic"] });
  expect(gig("prismic slices")).toMatchObject({ category: "dev_design", skills: ["prismic"] });
  expect(gig("hygraph")).toMatchObject({ category: "dev_design", skills: ["hygraph"] });
  expect(gig("prismic slices and hygraph schemas")).toMatchObject({ category: "dev_design", skills: ["prismic", "hygraph"] });
});

test("declined requirements and existing gig skills are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("prismic slices not required").category).toBeUndefined();
  expect(gig("prismic slices not required").skills).toBeUndefined();
  expect(gig("declined hygraph schemas").category).toBeUndefined();
  expect(gig("declined hygraph schemas").skills).toBeUndefined();
  expect(gig("prismic slices are not required").category).toBeUndefined();
  expect(gig("prismic slices are not required").skills).toBeUndefined();
  expect(gig("hygraph schemas are not needed").category).toBeUndefined();
  expect(gig("hygraph schemas are not needed").skills).toBeUndefined();
  expect(gig("declined the hygraph schemas").category).toBeUndefined();
  expect(gig("declined the hygraph schemas").skills).toBeUndefined();
});
