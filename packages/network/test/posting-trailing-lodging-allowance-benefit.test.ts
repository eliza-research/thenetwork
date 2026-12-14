import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["lodging allowance benefit", "lodging allowance benefit program", "lodging allowance provided benefit", "lodging allowance allowance benefit", "lodging allowance stipend benefit", "lodging allowance coverage benefit", "lodging allowance perk benefit program", "lodging allowance access benefit program", "lodging allowance benefit provided", "employee lodging allowance benefit", "lodging allowance benefits", "lodging allowance benefit included", "lodging-allowance benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["lodging-allowance benefit program", "lodging allowance benefit package", "includes lodging allowance benefit", "free lodging allowance benefit", "lodging allowance benefit-program", "lodging-allowance benefit-program", "lodging allowance-benefit", "lodging-allowance-benefit", "lodging allowance-benefit program", "lodging allowance benefit plan", "lodging allowance benefit offered", "lodging allowance benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("lodging allowance benefit.").must).toEqual(onlySql);
  expect(post("lodging  allowance benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("travel planning").must).toEqual([...onlySql, { skill: "travel_planning", level: 2 }]);
  expect(post("hospitality management").must).toEqual([...onlySql, { skill: "hospitality_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
