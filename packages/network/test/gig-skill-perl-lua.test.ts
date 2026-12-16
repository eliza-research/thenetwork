import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("perl programming and lua scripting read as gig skills like python", () => {
  expect(gig("perl programming")).toMatchObject({ category: "dev_design", skills: ["perl"] });
  expect(gig("perl developers")).toMatchObject({ category: "dev_design", skills: ["perl"] });
  expect(gig("lua scripting")).toMatchObject({ category: "dev_design", skills: ["lua"] });
  expect(gig("perl scripts and lua scripts")).toMatchObject({ category: "dev_design", skills: ["perl", "lua"] });
  expect(gig("perl scripting")).toMatchObject({ category: "dev_design", skills: ["perl"] });
  expect(gig("perl-programming")).toMatchObject({ category: "dev_design", skills: ["perl"] });
  expect(gig("lua-programming")).toMatchObject({ category: "dev_design", skills: ["lua"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("python developer")).toMatchObject({ category: "dev_design", skills: ["python"] });
  expect(gig("a pearl necklace").skills).toBeUndefined();
  expect(gig("perl").skills).toBeUndefined();
  expect(gig("lua").skills).toBeUndefined();
});
