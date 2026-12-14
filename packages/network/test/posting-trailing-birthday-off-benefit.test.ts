import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["birthday off benefit", "birthday off benefit program", "birthday off provided benefit", "birthday off allowance benefit", "birthday off stipend benefit", "birthday off coverage benefit", "birthday off perk benefit program", "birthday off access benefit program", "birthday off benefit provided", "employee birthday off benefit", "birthday off benefit program provided", "birthday off benefits", "birthday off benefit included", "birthday off benefit package", "includes birthday off benefit", "free birthday off benefit", "birthday off benefit-program", "birthday-off benefit-program", "birthday off benefit plan", "birthday off benefit offered", "birthday off benefits program", "birthday off-benefit", "birthday-off benefit", "birthday-off-benefit", "birthday off-benefit program", "birthday off benefits package", "employee birthday off benefits", "birthday off benefits included", "birthday-off benefits", "birthday off benefits plan", "birthday off benefits offered", "includes birthday off benefits", "free birthday off benefits", "a birthday off benefit", "the birthday off benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["(birthday off benefit)", "birthday off benefit?", "birthday off benefit:", "birthday off benefits program provided", "birthday\u2013off benefit", "a birthday off benefits", "the birthday off benefits", "free birthday off benefits program", "includes birthday off benefit program", "free birthday off benefit program", "birthday off benefit available", "birthday off benefits available", "employee birthday off benefits program", "our birthday off benefit", "with birthday off benefit", "birthday off\u2013benefit", "birthday off benefit for employees", "birthday off benefits for employees", "birthday off benefit for all employees", "birthday off benefits for all employees", "birthday off benefit for staff", "birthday off benefits for staff", "birthday off benefit for all staff", "birthday off benefits for all staff", "birthday\u2014off benefit", "birthday off\u2014benefit", "birthday\u2014off benefits", "birthday off\u2014benefits", "birthday\u2013off benefits", "birthday off\u2013benefits", "birthday off-benefits", "birthday-off-benefits", "birthday off-benefits program", "birthday-off benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("birthday off benefit.").must).toEqual(onlySql);
  expect(post("birthday  off benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
