import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("make.com scenarios and n8n workflows read as gig skills like shopify", () => {
  expect(gig("make.com scenarios")).toMatchObject({ category: "dev_design", skills: ["make_com"] });
  expect(gig("integromat scenarios")).toMatchObject({ category: "dev_design", skills: ["make_com"] });
  expect(gig("n8n workflows")).toMatchObject({ category: "dev_design", skills: ["n8n"] });
  expect(gig("make.com automations and n8n workflows")).toMatchObject({ category: "dev_design", skills: ["make_com", "n8n"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("shopify")).toMatchObject({ category: "dev_design", skills: ["shopify"] });
  expect(gig("make").skills).toBeUndefined();
});
