import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("netlify and digitalocean read as gig skills like react, without the word developer", () => {
  expect(gig("netlify")).toMatchObject({ category: "dev_design", skills: ["netlify"] });
  expect(gig("digitalocean")).toMatchObject({ category: "dev_design", skills: ["digitalocean"] });
  expect(gig("digital ocean")).toMatchObject({ category: "dev_design", skills: ["digitalocean"] });
  expect(gig("netlify and digitalocean")).toMatchObject({ category: "dev_design", skills: ["netlify", "digitalocean"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("react developer")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("shopify")).toMatchObject({ category: "dev_design", skills: ["shopify"] });
});
