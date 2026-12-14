import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["valet parking benefit", "valet parking benefit program", "valet parking provided benefit", "valet parking allowance benefit", "valet parking stipend benefit", "valet parking coverage benefit", "valet parking perk benefit program", "valet parking access benefit program", "valet parking benefit provided", "employee valet parking benefit", "valet parking benefit program provided", "valet parking benefits", "valet parking benefit included", "valet parking benefit package", "includes valet parking benefit", "free valet parking benefit", "valet parking benefit-program", "valet-parking benefit-program", "valet parking benefit plan", "valet parking benefit offered", "valet parking benefits program", "valet parking-benefit", "valet-parking benefit", "valet-parking-benefit", "valet parking-benefit program", "valet parking benefits package", "employee valet parking benefits", "valet parking benefits included", "valet-parking benefits", "valet parking benefits plan", "valet parking benefits offered", "includes valet parking benefits", "free valet parking benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["a valet parking benefit", "the valet parking benefit", "(valet parking benefit)", "valet parking benefit?", "valet parking benefit:", "valet parking benefits program provided", "valet\u2013parking benefit", "a valet parking benefits", "the valet parking benefits", "free valet parking benefits program", "includes valet parking benefit program", "free valet parking benefit program", "valet parking benefit available", "valet parking benefits available", "employee valet parking benefits program", "our valet parking benefit", "with valet parking benefit", "valet parking\u2013benefit", "valet parking benefit for employees", "valet parking benefits for employees", "valet parking benefit for all employees", "valet parking benefits for all employees", "valet parking benefit for staff", "valet parking benefits for staff", "valet parking benefit for all staff", "valet parking benefits for all staff", "valet\u2014parking benefit", "valet parking\u2014benefit", "valet\u2014parking benefits", "valet parking\u2014benefits", "valet\u2013parking benefits", "valet parking\u2013benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("valet parking benefit.").must).toEqual(onlySql);
  expect(post("valet  parking benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fleet management").must).toEqual([...onlySql, { skill: "fleet_management", level: 2 }]);
  expect(post("vehicle maintenance").must).toEqual([...onlySql, { skill: "vehicle_maintenance", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
