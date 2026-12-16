import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("firebase and supabase read as gig skills like shopify, without the word developer", () => {
  expect(gig("firebase")).toMatchObject({ category: "dev_design", skills: ["firebase"] });
  expect(gig("supabase")).toMatchObject({ category: "dev_design", skills: ["supabase"] });
  expect(gig("firebase and supabase")).toMatchObject({ category: "dev_design", skills: ["firebase", "supabase"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("shopify")).toMatchObject({ category: "dev_design", skills: ["shopify"] });
  expect(gig("react developer").skills).toEqual(["react"]);
});
