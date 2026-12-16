import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("workato automations and bardeen automations read as gig skills like shopify", () => {
  expect(gig("workato")).toMatchObject({ category: "dev_design", skills: ["workato"] });
  expect(gig("workato automations")).toMatchObject({ category: "dev_design", skills: ["workato"] });
  expect(gig("bardeen")).toMatchObject({ category: "dev_design", skills: ["bardeen"] });
  expect(gig("workato workflows and bardeen automations")).toMatchObject({ category: "dev_design", skills: ["workato", "bardeen"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("shopify")).toMatchObject({ category: "dev_design", skills: ["shopify"] });
});
