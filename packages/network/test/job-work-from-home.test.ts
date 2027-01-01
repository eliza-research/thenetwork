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

test("explicit hybrid or onsite is not overridden by WFH", () => {
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, hybrid, 2 days WFH, 3 days in office, in Brooklyn")).toMatchObject({ mode: "hybrid" });
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, WFH Fridays, onsite, in Brooklyn")).toMatchObject({ mode: "onsite" });
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, hybrid in Astoria, WFH 2 days")).toMatchObject({ mode: "hybrid" });
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, 2 days WFH, 3 days in office, in Brooklyn")).toMatchObject({ mode: "onsite" });
});

test("a refusal after work from home stays not remote", () => {
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, WFH not available, in Brooklyn")).toMatchObject({ mode: "onsite" });
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, work from home not possible, office in Brooklyn")).toMatchObject({ mode: "onsite" });
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, can't work from home, in Brooklyn")).toMatchObject({ mode: "onsite" });
});
