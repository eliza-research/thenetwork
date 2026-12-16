import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("databricks and apache spark read as gig skills like python", () => {
  expect(gig("databricks")).toMatchObject({ category: "dev_design", skills: ["databricks"] });
  expect(gig("apache spark")).toMatchObject({ category: "dev_design", skills: ["apache_spark"] });
  expect(gig("spark jobs")).toMatchObject({ category: "dev_design", skills: ["apache_spark"] });
  expect(gig("spark cluster")).toMatchObject({ category: "dev_design", skills: ["apache_spark"] });
  expect(gig("databricks and apache spark")).toMatchObject({ category: "dev_design", skills: ["databricks", "apache_spark"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("python developer")).toMatchObject({ category: "dev_design", skills: ["python"] });
  expect(gig("a spark").skills).toBeUndefined();
  expect(gig("spark plugs").skills).toBeUndefined();
});
