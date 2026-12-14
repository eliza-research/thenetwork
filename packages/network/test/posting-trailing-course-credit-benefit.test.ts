import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["course credit benefit", "course credit benefit program", "course credit provided benefit", "course credit allowance benefit", "course credit stipend benefit", "course credit coverage benefit", "course credit perk benefit program", "course credit access benefit program", "course credit benefit provided", "employee course credit benefit", "course credit benefit program provided", "course credit benefits", "course credit benefit included", "course credit benefit package", "includes course credit benefit", "free course credit benefit", "course credit benefit-program", "course-credit benefit-program", "course credit benefit plan", "course credit benefit offered", "course credit benefits program", "course credit-benefit", "course-credit benefit", "course-credit-benefit", "course credit-benefit program", "course credit benefits package", "employee course credit benefits", "course credit benefits included", "course-credit benefits", "course credit benefits plan", "course credit benefits offered", "includes course credit benefits", "free course credit benefits", "a course credit benefit", "the course credit benefit", "(course credit benefit)", "course credit benefit?", "course credit benefit:", "course credit benefits program provided", "course\u2013credit benefit", "a course credit benefits", "the course credit benefits", "free course credit benefits program", "includes course credit benefit program", "free course credit benefit program", "course credit benefit available", "course credit benefits available", "employee course credit benefits program", "our course credit benefit", "with course credit benefit", "course credit\u2013benefit", "course credit benefit for employees", "course credit benefit for team members", "course credit benefits for team members", "course credit benefit for colleagues", "course credit benefits for colleagues", "course credit benefit for teammates", "course credit benefits for teammates", "course credit benefits for workers", "course credit benefit for all workers", "course credit benefit for personnel", "course credit benefits for personnel"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["course credit benefits for employees", "course credit benefit for all employees", "course credit benefits for all employees", "course credit benefit for staff", "course credit benefits for staff", "course credit benefit for all staff", "course credit benefits for all staff", "course\u2014credit benefit", "course credit\u2014benefit", "course\u2014credit benefits", "course credit\u2014benefits", "course\u2013credit benefits", "course credit\u2013benefits", "course credit-benefits", "course-credit-benefits", "course credit-benefits program", "course-credit benefits program", "course-credit benefit program", "course-credit benefit plan", "course-credit benefits plan", "course credit benefit programs", "course credit benefits programs", "course credit benefits-program", "course\u2013credit benefit program", "course\u2014credit benefit program", "a course credit benefit program", "the course credit benefit program", "a course credit benefits program", "course\u2013credit\u2013benefit", "course\u2013credit\u2013benefits", "course\u2014credit\u2014benefit", "course credit benefit for team", "course credit benefits for team", "course credit benefit for the team", "course credit benefits for the team", "including course credit benefit", "including course credit benefits", "includes a course credit benefit", "includes the course credit benefit", "including a course credit benefit", "including the course credit benefit", "your course credit benefit", "course credit benefit packages", "course credit benefit plans", "course credit benefits packages", "course credit benefits plans", "course credit benefit for everyone", "course credit benefits for everyone", "course credit benefit for members", "course credit benefit for workers", "course\u2014credit\u2014benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("course credit benefit.").must).toEqual(onlySql);
  expect(post("course  credit benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("course design").must).toEqual([...onlySql, { skill: "course_design", level: 2 }]);
  expect(post("training delivery").must).toEqual([...onlySql, { skill: "training_delivery", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
