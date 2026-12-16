import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("drupal and joomla read as gig skills like shopify, without the word developer", () => {
  expect(gig("drupal")).toMatchObject({ category: "dev_design", skills: ["drupal"] });
  expect(gig("joomla")).toMatchObject({ category: "dev_design", skills: ["joomla"] });
  expect(gig("drupal and joomla")).toMatchObject({ category: "dev_design", skills: ["drupal", "joomla"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("shopify")).toMatchObject({ category: "dev_design", skills: ["shopify"] });
  expect(gig("react developer")).toMatchObject({ category: "dev_design", skills: ["react"] });
});
