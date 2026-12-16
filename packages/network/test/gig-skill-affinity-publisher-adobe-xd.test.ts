import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("affinity publisher and adobe xd read as gig skills like figma", () => {
  expect(gig("affinity publisher")).toMatchObject({ category: "dev_design", skills: ["affinity_publisher"] });
  expect(gig("affinity publisher layouts")).toMatchObject({ category: "dev_design", skills: ["affinity_publisher"] });
  expect(gig("adobe xd")).toMatchObject({ category: "dev_design", skills: ["adobe_xd"] });
  expect(gig("affinity publisher and adobe xd prototypes")).toMatchObject({ category: "dev_design", skills: ["affinity_publisher", "adobe_xd"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("figma")).toMatchObject({ category: "dev_design", skills: ["figma"] });
  expect(gig("a publisher").skills).toBeUndefined();
});
