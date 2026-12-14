import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["transportation allowance benefit", "transportation allowance benefit program", "transportation allowance stipend benefit", "transportation allowance benefits", "transportation-allowance benefit", "transportation-allowance benefit program", "transportation allowance benefit package", "free transportation allowance benefit", "transportation allowance benefit-program", "transportation-allowance benefit-program", "transportation allowance-benefit", "transportation-allowance-benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["transportation allowance-benefit program", "transportation allowance benefit plan", "transportation allowance benefit offered", "transportation-allowance benefits", "transportation allowance benefits plan", "free transportation allowance benefits", "a transportation allowance benefit", "the transportation allowance benefit", "(transportation allowance benefit)", "transportation allowance benefit?", "transportation allowance benefit:", "transportation\u2013allowance benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("transportation allowance benefit.").must).toEqual(onlySql);
  expect(post("transportation  allowance benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fleet management").must).toEqual([...onlySql, { skill: "fleet_management", level: 2 }]);
  expect(post("vehicle maintenance").must).toEqual([...onlySql, { skill: "vehicle_maintenance", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
