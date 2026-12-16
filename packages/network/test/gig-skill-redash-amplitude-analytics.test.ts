import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("redash dashboards and amplitude analytics read as gig skills like react", () => {
  expect(gig("redash")).toMatchObject({ category: "dev_design", skills: ["redash"] });
  expect(gig("redash dashboards")).toMatchObject({ category: "dev_design", skills: ["redash"] });
  expect(gig("amplitude analytics")).toMatchObject({ category: "dev_design", skills: ["amplitude_analytics"] });
  expect(gig("redash queries and amplitude dashboards")).toMatchObject({ category: "dev_design", skills: ["redash", "amplitude_analytics"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("amplitude").skills).toBeUndefined();
});
