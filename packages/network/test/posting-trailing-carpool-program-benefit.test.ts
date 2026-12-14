import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["carpool program benefit", "carpool program benefit program", "carpool program provided benefit", "carpool program allowance benefit", "carpool program stipend benefit", "carpool program coverage benefit", "carpool program perk benefit program", "carpool program access benefit program", "carpool program benefit provided", "employee carpool program benefit", "carpool program benefit program provided", "carpool program benefits", "carpool program benefit included", "carpool program benefit package", "includes carpool program benefit", "free carpool program benefit", "carpool program benefit-program", "carpool-program benefit-program", "carpool program benefit plan", "carpool program benefit offered", "carpool program benefits program", "carpool program-benefit", "carpool-program benefit", "carpool-program-benefit", "carpool program-benefit program", "carpool program benefits package", "employee carpool program benefits", "carpool program benefits included", "carpool-program benefits", "carpool program benefits plan", "carpool program benefits offered", "includes carpool program benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free carpool program benefits", "a carpool program benefit", "the carpool program benefit", "(carpool program benefit)", "carpool program benefit?", "carpool program benefit:", "carpool\u2013program benefit", "a carpool program benefits", "the carpool program benefits", "free carpool program benefits program", "includes carpool program benefit program", "free carpool program benefit program", "carpool program benefit available", "carpool program benefits available", "our carpool program benefit", "with carpool program benefit", "carpool program\u2013benefit", "carpool program benefit for employees", "carpool program benefits for employees", "carpool program benefit for staff", "carpool program benefits for staff", "carpool program benefit for all staff", "carpool program benefits for all staff", "carpool\u2014program benefit", "carpool program\u2014benefit", "carpool\u2014program benefits", "carpool program\u2014benefits", "carpool\u2013program benefits", "carpool program\u2013benefits", "carpool program-benefits", "carpool-program-benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("carpool program benefit.").must).toEqual(onlySql);
  expect(post("carpool  program benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fleet management").must).toEqual([...onlySql, { skill: "fleet_management", level: 2 }]);
  expect(post("vehicle maintenance").must).toEqual([...onlySql, { skill: "vehicle_maintenance", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
