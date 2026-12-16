import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("bitbucket pipelines and looker studio read as gig skills like react", () => {
  expect(gig("bitbucket pipelines")).toMatchObject({ category: "dev_design", skills: ["bitbucket"] });
  expect(gig("bitbucket pipeline")).toMatchObject({ category: "dev_design", skills: ["bitbucket"] });
  expect(gig("looker studio")).toMatchObject({ category: "dev_design", skills: ["looker_studio"] });
  expect(gig("bitbucket pipelines and looker studio")).toMatchObject({ category: "dev_design", skills: ["bitbucket", "looker_studio"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("react developer")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("bitbucket").skills).toBeUndefined();
  expect(gig("looker").skills).toBeUndefined();
});
