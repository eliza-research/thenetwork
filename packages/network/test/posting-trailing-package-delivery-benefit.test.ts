import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["package delivery benefit", "package delivery benefit program", "package delivery provided benefit", "package delivery allowance benefit", "package delivery stipend benefit", "package delivery coverage benefit", "package delivery perk benefit program", "package delivery access benefit program", "package delivery benefit provided", "employee package delivery benefit", "package delivery benefits", "package delivery benefit included", "package delivery benefit package", "includes package delivery benefit", "free package delivery benefit", "package delivery benefit-program", "package-delivery benefit-program", "package delivery benefit plan", "package delivery benefit offered", "package delivery benefits program", "package delivery-benefit", "package-delivery benefit", "package-delivery-benefit", "package delivery-benefit program", "package delivery benefits package", "employee package delivery benefits", "package delivery benefits included", "package-delivery benefits", "package delivery benefits plan", "package delivery benefits offered", "includes package delivery benefits", "free package delivery benefits", "a package delivery benefit", "the package delivery benefit", "(package delivery benefit)", "package delivery benefit?", "package delivery benefit:", "package\u2013delivery benefit", "a package delivery benefits", "the package delivery benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free package delivery benefits program", "free package delivery benefit program", "package delivery benefit available", "package delivery benefits available", "our package delivery benefit", "with package delivery benefit", "package delivery\u2013benefit", "package delivery benefit for employees", "package delivery benefits for employees", "package delivery benefit for staff", "package delivery benefits for staff", "package delivery benefit for all staff", "package delivery benefits for all staff", "package\u2014delivery benefit", "package delivery\u2014benefit", "package\u2014delivery benefits", "package delivery\u2014benefits", "package\u2013delivery benefits", "package delivery\u2013benefits", "package delivery-benefits", "package-delivery-benefits", "package delivery-benefits program", "package-delivery benefits program", "package delivery benefit for all employees", "package delivery benefits for all employees", "package-delivery benefit program", "package-delivery benefit plan", "package-delivery benefits plan", "package delivery benefit programs", "package delivery benefits programs", "package delivery benefits-program", "package\u2013delivery benefit program", "package\u2014delivery benefit program", "a package delivery benefit program", "the package delivery benefit program", "a package delivery benefits program", "package\u2013delivery\u2013benefit", "package\u2013delivery\u2013benefits", "package\u2014delivery\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("package delivery benefit.").must).toEqual(onlySql);
  expect(post("package  delivery benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
