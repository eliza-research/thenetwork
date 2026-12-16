import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("stripe integration and paypal checkout read as gig skills like shopify", () => {
  expect(gig("stripe integration")).toMatchObject({ category: "dev_design", skills: ["stripe"] });
  expect(gig("stripe checkout")).toMatchObject({ category: "dev_design", skills: ["stripe"] });
  expect(gig("paypal checkout")).toMatchObject({ category: "dev_design", skills: ["paypal"] });
  expect(gig("stripe api and paypal integration")).toMatchObject({ category: "dev_design", skills: ["stripe", "paypal"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("shopify")).toMatchObject({ category: "dev_design", skills: ["shopify"] });
  expect(gig("a stripe pattern shirt").skills).toBeUndefined();
  expect(gig("pay by paypal").skills).toBeUndefined();
});
