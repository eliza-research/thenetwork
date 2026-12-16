import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("vray and octane render read as gig skills like figma", () => {
  expect(gig("vray")).toMatchObject({ category: "dev_design", skills: ["vray"] });
  expect(gig("v-ray renders")).toMatchObject({ category: "dev_design", skills: ["vray"] });
  expect(gig("octane render")).toMatchObject({ category: "dev_design", skills: ["octane_render"] });
  expect(gig("octane-render")).toMatchObject({ category: "dev_design", skills: ["octane_render"] });
  expect(gig("vray renders and octane renders")).toMatchObject({ category: "dev_design", skills: ["vray", "octane_render"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("figma")).toMatchObject({ category: "dev_design", skills: ["figma"] });
  expect(gig("octane").skills).toBeUndefined();
});
