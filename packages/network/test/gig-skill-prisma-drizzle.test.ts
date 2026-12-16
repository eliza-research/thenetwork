import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("prisma schemas and drizzle migrations read as gig skills like react", () => {
  expect(gig("prisma schemas")).toMatchObject({ category: "dev_design", skills: ["prisma"] });
  expect(gig("prisma models")).toMatchObject({ category: "dev_design", skills: ["prisma"] });
  expect(gig("drizzle migrations")).toMatchObject({ category: "dev_design", skills: ["drizzle"] });
  expect(gig("prisma migrations and drizzle schemas")).toMatchObject({ category: "dev_design", skills: ["prisma", "drizzle"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("prisma").skills).toBeUndefined();
  expect(gig("drizzle").skills).toBeUndefined();
});
