import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["addiction support benefit", "addiction support benefit program", "addiction support provided benefit", "addiction support allowance benefit", "addiction support stipend benefit", "addiction support coverage benefit", "addiction support perk benefit program", "addiction support access benefit program", "addiction support benefit provided", "employee addiction support benefit", "addiction support benefits", "addiction support benefit included", "addiction support benefit package", "includes addiction support benefit", "free addiction support benefit", "addiction support benefit-program", "addiction-support benefit-program", "addiction support benefit plan", "addiction support benefit offered", "addiction support benefits program", "addiction support-benefit", "addiction-support benefit", "addiction-support-benefit", "addiction support-benefit program", "addiction support benefits package", "employee addiction support benefits", "addiction support benefits included", "addiction-support benefits", "addiction support benefits plan", "addiction support benefits offered", "includes addiction support benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free addiction support benefits", "a addiction support benefit", "the addiction support benefit", "(addiction support benefit)", "addiction support benefit?", "addiction support benefit:", "addiction\u2013support benefit", "a addiction support benefits", "the addiction support benefits", "free addiction support benefits program", "free addiction support benefit program", "addiction support benefit available", "addiction support benefits available", "our addiction support benefit", "with addiction support benefit", "addiction support\u2013benefit", "addiction support benefit for employees", "addiction support benefits for employees", "addiction support benefit for staff", "addiction support benefits for staff", "addiction support benefit for all staff", "addiction support benefits for all staff", "addiction\u2014support benefit", "addiction support\u2014benefit", "addiction\u2014support benefits", "addiction support\u2014benefits", "addiction\u2013support benefits", "addiction support\u2013benefits", "addiction support-benefits", "addiction-support-benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("addiction support benefit.").must).toEqual(onlySql);
  expect(post("addiction  support benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("patient services").must).toEqual([...onlySql, { skill: "patient_services", level: 2 }]);
  expect(post("health coaching").must).toEqual([...onlySql, { skill: "health_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
