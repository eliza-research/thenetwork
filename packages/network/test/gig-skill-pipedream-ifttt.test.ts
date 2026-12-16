import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("pipedream workflows and ifttt applets read as gig skills like shopify", () => {
  expect(gig("pipedream")).toMatchObject({ category: "dev_design", skills: ["pipedream"] });
  expect(gig("pipedream workflows")).toMatchObject({ category: "dev_design", skills: ["pipedream"] });
  expect(gig("ifttt applets")).toMatchObject({ category: "dev_design", skills: ["ifttt"] });
  expect(gig("pipedream workflows and ifttt automations")).toMatchObject({ category: "dev_design", skills: ["pipedream", "ifttt"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("shopify")).toMatchObject({ category: "dev_design", skills: ["shopify"] });
});
