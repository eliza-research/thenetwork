import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("salesforce and hubspot read as gig skills like shopify, without the word developer", () => {
  expect(gig("salesforce")).toMatchObject({ category: "dev_design", skills: ["salesforce"] });
  expect(gig("hubspot")).toMatchObject({ category: "dev_design", skills: ["hubspot"] });
  expect(gig("salesforce and hubspot").skills).toEqual(["salesforce", "hubspot"]);
});

test("existing gig skills are unchanged", () => {
  expect(gig("shopify")).toMatchObject({ category: "dev_design", skills: ["shopify"] });
  expect(gig("react developer").skills).toEqual(["react"]);
});
