import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["garage parking benefit", "garage parking benefit program", "garage parking provided benefit", "garage parking allowance benefit", "garage parking stipend benefit", "garage parking coverage benefit", "garage parking perk benefit program", "garage parking access benefit program", "garage parking benefit provided", "employee garage parking benefit", "garage parking benefit program provided", "garage parking benefits", "garage parking benefit included", "garage parking benefit package", "includes garage parking benefit", "free garage parking benefit", "garage parking benefit-program", "garage-parking benefit-program", "garage parking benefit plan", "garage parking benefit offered", "garage parking benefits program", "garage parking-benefit", "garage-parking benefit", "garage-parking-benefit", "garage parking-benefit program", "garage parking benefits package", "employee garage parking benefits", "garage parking benefits included", "garage-parking benefits", "garage parking benefits plan", "garage parking benefits offered", "includes garage parking benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free garage parking benefits", "a garage parking benefit", "the garage parking benefit", "(garage parking benefit)", "garage parking benefit?", "garage parking benefit:", "garage parking benefits program provided", "garage\u2013parking benefit", "a garage parking benefits", "the garage parking benefits", "free garage parking benefits program", "includes garage parking benefit program", "free garage parking benefit program", "garage parking benefit available", "garage parking benefits available", "employee garage parking benefits program", "our garage parking benefit", "with garage parking benefit", "garage parking\u2013benefit", "garage parking benefit for employees", "garage parking benefits for employees", "garage parking benefit for all employees", "garage parking benefit for staff", "garage parking benefits for staff", "garage parking benefit for all staff", "garage parking benefits for all staff", "garage\u2014parking benefit", "garage parking\u2014benefit", "garage\u2014parking benefits", "garage parking\u2014benefits", "garage\u2013parking benefits", "garage parking\u2013benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("garage parking benefit.").must).toEqual(onlySql);
  expect(post("garage  parking benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fleet management").must).toEqual([...onlySql, { skill: "fleet_management", level: 2 }]);
  expect(post("vehicle maintenance").must).toEqual([...onlySql, { skill: "vehicle_maintenance", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
