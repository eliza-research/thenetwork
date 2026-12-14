import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["anniversary off benefit", "anniversary off benefit program", "anniversary off provided benefit", "anniversary off allowance benefit", "anniversary off stipend benefit", "anniversary off coverage benefit", "anniversary off perk benefit program", "anniversary off access benefit program", "anniversary off benefit provided", "employee anniversary off benefit", "anniversary off benefit program provided", "anniversary off benefits", "anniversary off benefit included", "anniversary off benefit package", "includes anniversary off benefit", "free anniversary off benefit", "anniversary off benefit-program", "anniversary-off benefit-program", "anniversary off benefit plan", "anniversary off benefit offered", "anniversary off benefits program", "anniversary off-benefit", "anniversary-off benefit", "anniversary-off-benefit", "anniversary off-benefit program", "anniversary off benefits package", "employee anniversary off benefits", "anniversary off benefits included", "anniversary-off benefits", "anniversary off benefits plan", "anniversary off benefits offered", "includes anniversary off benefits", "free anniversary off benefits", "a anniversary off benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["the anniversary off benefit", "(anniversary off benefit)", "anniversary off benefit?", "anniversary off benefit:", "anniversary\u2013off benefit", "a anniversary off benefits", "the anniversary off benefits", "free anniversary off benefits program", "includes anniversary off benefit program", "free anniversary off benefit program", "anniversary off benefit available", "anniversary off benefits available", "our anniversary off benefit", "with anniversary off benefit", "anniversary off\u2013benefit", "anniversary off benefit for employees", "anniversary off benefits for employees", "anniversary off benefit for staff", "anniversary off benefits for staff", "anniversary off benefit for all staff", "anniversary off benefits for all staff", "anniversary\u2014off benefit", "anniversary off\u2014benefit", "anniversary\u2014off benefits", "anniversary off\u2014benefits", "anniversary\u2013off benefits", "anniversary off\u2013benefits", "anniversary off-benefits", "anniversary-off-benefits", "anniversary off-benefits program", "anniversary-off benefits program", "anniversary off benefit for all employees", "anniversary off benefits for all employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("anniversary off benefit.").must).toEqual(onlySql);
  expect(post("anniversary  off benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
