import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("supertokens sessions and authentik flows read as gig skills like react", () => {
  expect(gig("supertokens")).toMatchObject({ category: "dev_design", skills: ["supertokens"] });
  expect(gig("supertokens sessions")).toMatchObject({ category: "dev_design", skills: ["supertokens"] });
  expect(gig("authentik")).toMatchObject({ category: "dev_design", skills: ["authentik"] });
  expect(gig("supertokens recipes and authentik flows")).toMatchObject({ category: "dev_design", skills: ["supertokens", "authentik"] });
});

test("declined requirements and existing gig skills are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("supertokens sessions not required").category).toBeUndefined();
  expect(gig("supertokens sessions not required").skills).toBeUndefined();
  expect(gig("declined authentik flows").category).toBeUndefined();
  expect(gig("declined authentik flows").skills).toBeUndefined();
});
