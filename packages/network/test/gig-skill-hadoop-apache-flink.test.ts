import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("hadoop and apache flink read as gig skills like python", () => {
  expect(gig("hadoop")).toMatchObject({ category: "dev_design", skills: ["hadoop"] });
  expect(gig("apache flink")).toMatchObject({ category: "dev_design", skills: ["apache_flink"] });
  expect(gig("flink jobs")).toMatchObject({ category: "dev_design", skills: ["apache_flink"] });
  expect(gig("hadoop and apache flink")).toMatchObject({ category: "dev_design", skills: ["hadoop", "apache_flink"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("python developer")).toMatchObject({ category: "dev_design", skills: ["python"] });
  expect(gig("flink").skills).toBeUndefined();
});
