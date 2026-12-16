import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("firestore collections and directus schemas read as gig skills like react", () => {
  expect(gig("firestore")).toMatchObject({ category: "dev_design", skills: ["firestore"] });
  expect(gig("firestore collections")).toMatchObject({ category: "dev_design", skills: ["firestore"] });
  expect(gig("directus")).toMatchObject({ category: "dev_design", skills: ["directus"] });
  expect(gig("firestore schemas and directus configs")).toMatchObject({ category: "dev_design", skills: ["firestore", "directus"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
});
