import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["travel allowance benefit", "travel allowance benefit program", "travel allowance provided benefit", "travel allowance allowance benefit", "travel allowance stipend benefit", "travel allowance coverage benefit", "travel allowance perk benefit program", "travel allowance access benefit program", "travel allowance benefit provided", "employee travel allowance benefit", "travel allowance benefits", "travel allowance benefit included", "travel-allowance benefit", "travel-allowance benefit program", "travel allowance benefit package", "includes travel allowance benefit", "free travel allowance benefit", "travel allowance benefit-program", "travel-allowance benefit-program", "travel allowance-benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["travel-allowance-benefit", "travel allowance-benefit program", "travel allowance benefit plan", "travel allowance benefit offered", "travel allowance benefits program", "travel allowance benefits package", "employee travel allowance benefits", "travel allowance benefits included", "travel-allowance benefits", "travel allowance benefits plan", "travel allowance benefits offered", "includes travel allowance benefits", "free travel allowance benefits", "a travel allowance benefit", "the travel allowance benefit", "(travel allowance benefit)", "travel allowance benefit?", "travel allowance benefit:", "travel\u2013allowance benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("travel allowance benefit.").must).toEqual(onlySql);
  expect(post("travel  allowance benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("travel planning").must).toEqual([...onlySql, { skill: "travel_planning", level: 2 }]);
  expect(post("hospitality management").must).toEqual([...onlySql, { skill: "hospitality_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
