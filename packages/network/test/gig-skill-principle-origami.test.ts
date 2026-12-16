import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("principle app and origami studio read as gig skills like figma", () => {
  expect(gig("principle app")).toMatchObject({ category: "dev_design", skills: ["principle_app"] });
  expect(gig("principle prototypes")).toMatchObject({ category: "dev_design", skills: ["principle_app"] });
  expect(gig("origami studio")).toMatchObject({ category: "dev_design", skills: ["origami_studio"] });
  expect(gig("principle apps and origami prototypes")).toMatchObject({ category: "dev_design", skills: ["principle_app", "origami_studio"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("figma")).toMatchObject({ category: "dev_design", skills: ["figma"] });
  expect(gig("principle").skills).toBeUndefined();
  expect(gig("origami").skills).toBeUndefined();
});
