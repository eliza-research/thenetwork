import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

test("a job post said work from home or WFH reads remote", () => {
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, work from home")).toMatchObject({ title: "data analyst", mode: "remote" });
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, WFH")).toMatchObject({ title: "data analyst", mode: "remote" });
  expect(parsePosting("hiring a data analyst work from home, $90k-$120k")).toMatchObject({ title: "data analyst", mode: "remote" });
});

test("refused work-from-home stays not remote", () => {
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, hybrid, not work from home")).toMatchObject({ mode: "hybrid" });
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, not work from home, in Brooklyn")).toMatchObject({ mode: "onsite" });
});
