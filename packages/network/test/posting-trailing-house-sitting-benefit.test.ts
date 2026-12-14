import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["house sitting benefit", "house sitting benefit program", "house sitting provided benefit", "house sitting allowance benefit", "house sitting stipend benefit", "house sitting coverage benefit", "house sitting perk benefit program", "house sitting access benefit program", "house sitting benefit provided", "employee house sitting benefit", "house sitting benefit program provided", "house sitting benefits", "house sitting benefit included", "house sitting benefit package", "includes house sitting benefit", "free house sitting benefit", "house sitting benefit-program", "house-sitting benefit-program", "house sitting benefit plan", "house sitting benefit offered", "house sitting benefits program", "house sitting-benefit", "house-sitting benefit", "house-sitting-benefit", "house sitting-benefit program", "house sitting benefits package"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["employee house sitting benefits", "house sitting benefits included", "house-sitting benefits", "house sitting benefits plan", "house sitting benefits offered", "includes house sitting benefits", "free house sitting benefits", "a house sitting benefit", "the house sitting benefit", "(house sitting benefit)", "house sitting benefit?", "house sitting benefit:", "house sitting benefits program provided", "house\u2013sitting benefit", "a house sitting benefits", "the house sitting benefits", "free house sitting benefits program", "includes house sitting benefit program", "free house sitting benefit program", "house sitting benefit available", "house sitting benefits available", "employee house sitting benefits program", "our house sitting benefit", "with house sitting benefit", "house sitting\u2013benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("house sitting benefit.").must).toEqual(onlySql);
  expect(post("house  sitting benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
