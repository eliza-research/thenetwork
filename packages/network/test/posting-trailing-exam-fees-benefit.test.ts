import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["exam fees benefit", "exam fees benefit program", "exam fees provided benefit", "exam fees allowance benefit", "exam fees stipend benefit", "exam fees coverage benefit", "exam fees perk benefit program", "exam fees access benefit program", "exam fees benefit provided", "employee exam fees benefit", "exam fees benefit program provided", "exam fees benefits", "exam fees benefit included", "exam fees benefit package", "includes exam fees benefit", "free exam fees benefit", "exam fees benefit-program", "exam-fees benefit-program", "exam fees benefit plan", "exam fees benefit offered", "exam fees benefits program", "exam fees-benefit", "exam-fees benefit", "exam-fees-benefit", "exam fees-benefit program", "exam fees benefits package", "employee exam fees benefits", "exam fees benefits included", "exam-fees benefits", "exam fees benefits plan", "exam fees benefits offered"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["includes exam fees benefits", "free exam fees benefits", "a exam fees benefit", "the exam fees benefit", "(exam fees benefit)", "exam fees benefit?", "exam fees benefit:", "exam fees benefits program provided", "exam\u2013fees benefit", "a exam fees benefits", "the exam fees benefits", "free exam fees benefits program", "includes exam fees benefit program", "free exam fees benefit program", "exam fees benefit available", "exam fees benefits available", "employee exam fees benefits program", "our exam fees benefit", "with exam fees benefit", "exam fees\u2013benefit", "exam fees benefit for employees", "exam fees benefits for employees", "exam fees benefit for all employees", "exam fees benefits for all employees", "exam fees benefit for staff", "exam fees benefits for staff", "exam fees benefit for all staff", "exam fees benefits for all staff", "exam\u2014fees benefit", "exam fees\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("exam fees benefit.").must).toEqual(onlySql);
  expect(post("exam  fees benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("course design").must).toEqual([...onlySql, { skill: "course_design", level: 2 }]);
  expect(post("training delivery").must).toEqual([...onlySql, { skill: "training_delivery", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
