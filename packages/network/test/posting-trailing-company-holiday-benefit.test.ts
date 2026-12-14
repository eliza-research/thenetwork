import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["company holiday benefit", "company holiday benefit program", "company holiday provided benefit", "company holiday allowance benefit", "company holiday stipend benefit", "company holiday coverage benefit", "company holiday perk benefit program", "company holiday access benefit program", "company holiday benefit provided", "employee company holiday benefit", "company holiday benefit program provided", "company holiday benefits", "company holiday benefit included", "company holiday benefit package", "includes company holiday benefit", "free company holiday benefit", "company holiday benefit-program", "company-holiday benefit-program", "company holiday benefit plan", "company holiday benefit offered", "company holiday benefits program", "company holiday-benefit", "company-holiday benefit", "company-holiday-benefit", "company holiday-benefit program", "company holiday benefits package", "employee company holiday benefits", "company holiday benefits included", "company-holiday benefits", "company holiday benefits plan", "company holiday benefits offered", "includes company holiday benefits", "free company holiday benefits", "a company holiday benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["the company holiday benefit", "(company holiday benefit)", "company holiday benefit?", "company holiday benefit:", "company\u2013holiday benefit", "a company holiday benefits", "the company holiday benefits", "free company holiday benefits program", "includes company holiday benefit program", "free company holiday benefit program", "company holiday benefit available", "company holiday benefits available", "our company holiday benefit", "with company holiday benefit", "company holiday\u2013benefit", "company holiday benefit for employees", "company holiday benefits for employees", "company holiday benefit for staff", "company holiday benefits for staff", "company holiday benefit for all staff", "company holiday benefits for all staff", "company\u2014holiday benefit", "company holiday\u2014benefit", "company\u2014holiday benefits", "company holiday\u2014benefits", "company\u2013holiday benefits", "company holiday\u2013benefits", "company holiday-benefits", "company-holiday-benefits", "company holiday-benefits program", "company-holiday benefits program", "company holiday benefit for all employees", "company holiday benefits for all employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("company holiday benefit.").must).toEqual(onlySql);
  expect(post("company  holiday benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
