import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("mailchimp, klaviyo, and zapier read as gig skills like shopify, without the word developer", () => {
  expect(gig("mailchimp")).toMatchObject({ category: "dev_design", skills: ["mailchimp"] });
  expect(gig("klaviyo")).toMatchObject({ category: "dev_design", skills: ["klaviyo"] });
  expect(gig("zapier")).toMatchObject({ category: "dev_design", skills: ["zapier"] });
  expect(gig("mailchimp and zapier")).toMatchObject({ category: "dev_design", skills: ["mailchimp", "zapier"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("shopify")).toMatchObject({ category: "dev_design", skills: ["shopify"] });
  expect(gig("react developer").skills).toEqual(["react"]);
});
