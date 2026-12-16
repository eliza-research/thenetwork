import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("tailwind css, squarespace, and wix website read as gig skills like shopify, without the word developer", () => {
  expect(gig("tailwind css")).toMatchObject({ category: "dev_design", skills: ["tailwind"] });
  expect(gig("tailwindcss")).toMatchObject({ category: "dev_design", skills: ["tailwind"] });
  expect(gig("squarespace")).toMatchObject({ category: "dev_design", skills: ["squarespace"] });
  expect(gig("wix website")).toMatchObject({ category: "dev_design", skills: ["wix"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("shopify")).toMatchObject({ category: "dev_design", skills: ["shopify"] });
  expect(gig("candle wick trimming").skills).toBeUndefined();
});
