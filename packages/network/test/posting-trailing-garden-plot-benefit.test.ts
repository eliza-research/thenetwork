import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["garden plot benefit", "garden plot benefit program", "garden plot provided benefit", "garden plot allowance benefit", "garden plot stipend benefit", "garden plot coverage benefit", "garden plot perk benefit program", "garden plot access benefit program", "garden plot benefit provided", "employee garden plot benefit", "garden plot benefit program provided", "garden plot benefits", "garden plot benefit included", "garden plot benefit package", "includes garden plot benefit", "free garden plot benefit", "garden plot benefit-program", "garden-plot benefit-program", "garden plot benefit plan", "garden plot benefit offered", "garden plot benefits program", "garden plot-benefit", "garden-plot benefit", "garden-plot-benefit", "garden plot-benefit program", "garden plot benefits package"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["employee garden plot benefits", "garden plot benefits included", "garden-plot benefits", "garden plot benefits plan", "garden plot benefits offered", "includes garden plot benefits", "free garden plot benefits", "a garden plot benefit", "the garden plot benefit", "(garden plot benefit)", "garden plot benefit?", "garden plot benefit:", "garden plot benefits program provided", "garden\u2013plot benefit", "a garden plot benefits", "the garden plot benefits", "free garden plot benefits program", "includes garden plot benefit program", "free garden plot benefit program", "garden plot benefit available", "garden plot benefits available", "employee garden plot benefits program", "our garden plot benefit", "with garden plot benefit", "garden plot\u2013benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("garden plot benefit.").must).toEqual(onlySql);
  expect(post("garden  plot benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
