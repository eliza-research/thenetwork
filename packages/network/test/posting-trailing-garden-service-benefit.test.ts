import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["garden service benefit", "garden service benefit program", "garden service provided benefit", "garden service allowance benefit", "garden service stipend benefit", "garden service coverage benefit", "garden service perk benefit program", "garden service access benefit program", "garden service benefit provided", "employee garden service benefit", "garden service benefit program provided", "garden service benefits", "garden service benefit included", "garden service benefit package", "includes garden service benefit", "free garden service benefit", "garden service benefit-program", "garden-service benefit-program", "garden service benefit plan", "garden service benefit offered", "garden service benefits program", "garden service-benefit", "garden-service benefit", "garden-service-benefit", "garden service-benefit program", "garden service benefits package"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["employee garden service benefits", "garden service benefits included", "garden-service benefits", "garden service benefits plan", "garden service benefits offered", "includes garden service benefits", "free garden service benefits", "a garden service benefit", "the garden service benefit", "(garden service benefit)", "garden service benefit?", "garden service benefit:", "garden service benefits program provided", "garden\u2013service benefit", "a garden service benefits", "the garden service benefits", "free garden service benefits program", "includes garden service benefit program", "free garden service benefit program", "garden service benefit available", "garden service benefits available", "employee garden service benefits program", "our garden service benefit", "with garden service benefit", "garden service\u2013benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("garden service benefit.").must).toEqual(onlySql);
  expect(post("garden  service benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
