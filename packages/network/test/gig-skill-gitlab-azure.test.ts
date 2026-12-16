import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("gitlab and azure devops read as gig skills like react", () => {
  expect(gig("gitlab")).toMatchObject({ category: "dev_design", skills: ["gitlab"] });
  expect(gig("microsoft azure")).toMatchObject({ category: "dev_design", skills: ["azure"] });
  expect(gig("azure devops")).toMatchObject({ category: "dev_design", skills: ["azure"] });
  expect(gig("gitlab and azure pipelines")).toMatchObject({ category: "dev_design", skills: ["gitlab", "azure"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("react developer")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("an azure sky for the backdrop").skills).toBeUndefined();
});
