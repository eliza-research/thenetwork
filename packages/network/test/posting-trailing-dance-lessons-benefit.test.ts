import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["dance lessons benefit", "dance lessons benefit program", "dance lessons provided benefit", "dance lessons allowance benefit", "dance lessons stipend benefit", "dance lessons coverage benefit", "dance lessons perk benefit program", "dance lessons access benefit program", "dance lessons benefit provided", "employee dance lessons benefit", "dance lessons benefit program provided", "dance lessons benefits", "dance lessons benefit included", "dance lessons benefit package", "includes dance lessons benefit", "free dance lessons benefit", "dance lessons benefit-program", "dance-lessons benefit-program", "dance lessons benefit plan", "dance lessons benefit offered", "dance lessons benefits program", "dance lessons-benefit", "dance-lessons benefit", "dance-lessons-benefit", "dance lessons-benefit program", "dance lessons benefits package", "employee dance lessons benefits", "dance lessons benefits included", "dance-lessons benefits", "dance lessons benefits plan", "dance lessons benefits offered", "includes dance lessons benefits", "free dance lessons benefits", "a dance lessons benefit", "the dance lessons benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["(dance lessons benefit)", "dance lessons benefit?", "dance lessons benefit:", "dance lessons benefits program provided", "dance\u2013lessons benefit", "a dance lessons benefits", "the dance lessons benefits", "free dance lessons benefits program", "includes dance lessons benefit program", "free dance lessons benefit program", "dance lessons benefit available", "dance lessons benefits available", "employee dance lessons benefits program", "our dance lessons benefit", "with dance lessons benefit", "dance lessons\u2013benefit", "dance lessons benefit for employees", "dance lessons benefits for employees", "dance lessons benefit for all employees", "dance lessons benefits for all employees", "dance lessons benefit for staff", "dance lessons benefits for staff", "dance lessons benefit for all staff", "dance lessons benefits for all staff", "dance\u2014lessons benefit", "dance lessons\u2014benefit", "dance\u2014lessons benefits", "dance lessons\u2014benefits", "dance\u2013lessons benefits", "dance lessons\u2013benefits", "dance lessons-benefits", "dance-lessons-benefits", "dance lessons-benefits program", "dance-lessons benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("dance lessons benefit.").must).toEqual(onlySql);
  expect(post("dance  lessons benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("course design").must).toEqual([...onlySql, { skill: "course_design", level: 2 }]);
  expect(post("training delivery").must).toEqual([...onlySql, { skill: "training_delivery", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
