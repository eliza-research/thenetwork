import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["commuting allowance benefit", "commuting allowance benefit program", "commuting allowance provided benefit", "commuting allowance allowance benefit", "commuting allowance stipend benefit", "commuting allowance coverage benefit", "commuting allowance perk benefit program", "commuting allowance benefit provided", "employee commuting allowance benefit", "commuting allowance benefits", "commuting allowance benefit included", "commuting-allowance benefit", "commuting-allowance benefit program", "commuting allowance benefit package", "includes commuting allowance benefit", "free commuting allowance benefit", "commuting allowance benefit-program", "commuting-allowance benefit-program", "commuting allowance-benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["commuting-allowance-benefit", "commuting allowance-benefit program", "commuting allowance benefit plan", "commuting allowance benefit offered", "commuting allowance benefits program", "commuting allowance benefits package", "employee commuting allowance benefits", "commuting allowance benefits included", "commuting-allowance benefits", "commuting allowance benefits plan", "commuting allowance benefits offered", "includes commuting allowance benefits", "free commuting allowance benefits", "a commuting allowance benefit", "the commuting allowance benefit", "(commuting allowance benefit)", "commuting allowance benefit?", "commuting allowance benefit:", "commuting\u2013allowance benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("commuting allowance benefit.").must).toEqual(onlySql);
  expect(post("commuting  allowance benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fleet management").must).toEqual([...onlySql, { skill: "fleet_management", level: 2 }]);
  expect(post("vehicle maintenance").must).toEqual([...onlySql, { skill: "vehicle_maintenance", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
