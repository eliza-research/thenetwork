import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("adalo and glide apps read as gig skills like figma", () => {
  expect(gig("adalo")).toMatchObject({ category: "dev_design", skills: ["adalo"] });
  expect(gig("adalo apps")).toMatchObject({ category: "dev_design", skills: ["adalo"] });
  expect(gig("glide app")).toMatchObject({ category: "dev_design", skills: ["glide_apps"] });
  expect(gig("adalo apps and glide apps")).toMatchObject({ category: "dev_design", skills: ["adalo", "glide_apps"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("figma")).toMatchObject({ category: "dev_design", skills: ["figma"] });
  expect(gig("glide").skills).toBeUndefined();
});
