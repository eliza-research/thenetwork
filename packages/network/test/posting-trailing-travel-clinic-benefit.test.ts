import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["travel clinic benefit", "travel clinic benefit program", "travel clinic provided benefit", "travel clinic allowance benefit", "travel clinic stipend benefit", "travel clinic coverage benefit", "travel clinic perk benefit program", "travel clinic access benefit program", "travel clinic benefit provided", "employee travel clinic benefit", "travel clinic benefit program provided", "travel clinic benefits", "travel clinic benefit included", "travel clinic benefit package", "includes travel clinic benefit", "free travel clinic benefit", "travel clinic benefit-program", "travel-clinic benefit-program", "travel clinic benefit plan", "travel clinic benefit offered", "travel clinic benefits program", "travel clinic-benefit", "travel-clinic benefit", "travel-clinic-benefit", "travel clinic-benefit program", "travel clinic benefits package", "employee travel clinic benefits", "travel clinic benefits included", "travel-clinic benefits", "travel clinic benefits plan", "travel clinic benefits offered", "includes travel clinic benefits", "free travel clinic benefits", "a travel clinic benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["the travel clinic benefit", "(travel clinic benefit)", "travel clinic benefit?", "travel clinic benefit:", "travel clinic benefits program provided", "travel\u2013clinic benefit", "a travel clinic benefits", "the travel clinic benefits", "free travel clinic benefits program", "includes travel clinic benefit program", "free travel clinic benefit program", "travel clinic benefit available", "travel clinic benefits available", "employee travel clinic benefits program", "our travel clinic benefit", "with travel clinic benefit", "travel clinic\u2013benefit", "travel clinic benefit for employees", "travel clinic benefits for employees", "travel clinic benefit for all employees", "travel clinic benefits for all employees", "travel clinic benefit for staff", "travel clinic benefits for staff", "travel clinic benefit for all staff", "travel clinic benefits for all staff", "travel\u2014clinic benefit", "travel clinic\u2014benefit", "travel\u2014clinic benefits", "travel clinic\u2014benefits", "travel\u2013clinic benefits", "travel clinic\u2013benefits", "travel clinic-benefits", "travel-clinic-benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("travel clinic benefit.").must).toEqual(onlySql);
  expect(post("travel  clinic benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("patient services").must).toEqual([...onlySql, { skill: "patient_services", level: 2 }]);
  expect(post("health coaching").must).toEqual([...onlySql, { skill: "health_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
