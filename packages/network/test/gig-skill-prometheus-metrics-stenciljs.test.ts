import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("prometheus metrics and stenciljs components read as gig skills like react", () => {
  expect(gig("prometheus metrics")).toMatchObject({ category: "dev_design", skills: ["prometheus"] });
  expect(gig("prometheus dashboards")).toMatchObject({ category: "dev_design", skills: ["prometheus"] });
  expect(gig("stenciljs")).toMatchObject({ category: "dev_design", skills: ["stenciljs"] });
  expect(gig("prometheus alerts and stenciljs components")).toMatchObject({ category: "dev_design", skills: ["prometheus", "stenciljs"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("prometheus").skills).toBeUndefined();
});
