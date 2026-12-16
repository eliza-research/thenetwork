import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("woocommerce and magento read as gig skills like shopify, without the word developer", () => {
  expect(gig("woocommerce")).toMatchObject({ category: "dev_design", skills: ["woocommerce"] });
  expect(gig("woo commerce")).toMatchObject({ category: "dev_design", skills: ["woocommerce"] });
  expect(gig("magento")).toMatchObject({ category: "dev_design", skills: ["magento"] });
  expect(gig("woocommerce and magento")).toMatchObject({ category: "dev_design", skills: ["woocommerce", "magento"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("shopify")).toMatchObject({ category: "dev_design", skills: ["shopify"] });
  expect(gig("react developer")).toMatchObject({ category: "dev_design", skills: ["react"] });
});
