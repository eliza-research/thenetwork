import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("google analytics and mixpanel read as writing_ops gig skills like data entry", () => {
  expect(gig("google analytics")).toMatchObject({ category: "writing_ops", skills: ["google_analytics"] });
  expect(gig("google analytics dashboards")).toMatchObject({ category: "writing_ops", skills: ["google_analytics"] });
  expect(gig("mixpanel")).toMatchObject({ category: "writing_ops", skills: ["mixpanel"] });
  expect(gig("google analytics and mixpanel")).toMatchObject({ category: "writing_ops", skills: ["google_analytics", "mixpanel"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("data entry").category).toBe("writing_ops");
  expect(gig("data entry").skills).toBeUndefined();
  expect(gig("analytics").skills).toBeUndefined();
});
