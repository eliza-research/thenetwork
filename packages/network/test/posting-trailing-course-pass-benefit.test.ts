import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["course pass benefit", "course pass benefit program", "course pass provided benefit", "course pass allowance benefit", "course pass stipend benefit", "course pass coverage benefit", "course pass perk benefit program", "course pass access benefit program", "course pass benefit provided", "employee course pass benefit", "course pass benefit program provided", "course pass benefits", "course pass benefit included", "course pass benefit package", "includes course pass benefit", "free course pass benefit", "course pass benefit-program", "course-pass benefit-program", "course pass benefit plan", "course pass benefit offered", "course pass benefits program", "course pass-benefit", "course-pass benefit", "course-pass-benefit", "course pass-benefit program", "course pass benefits package", "employee course pass benefits", "course pass benefits included", "course-pass benefits", "course pass benefits plan", "course pass benefits offered", "includes course pass benefits", "free course pass benefits", "a course pass benefit", "the course pass benefit", "(course pass benefit)", "course pass benefit?", "course pass benefit:", "course pass benefits program provided", "course\u2013pass benefit", "a course pass benefits", "the course pass benefits", "free course pass benefits program", "includes course pass benefit program", "free course pass benefit program", "course pass benefit available", "course pass benefits available", "employee course pass benefits program", "our course pass benefit", "with course pass benefit", "course pass\u2013benefit", "course pass benefit for employees", "course pass benefits for employees", "course pass benefit for all employees", "course pass benefits for all employees", "course pass benefit for staff", "course pass benefits for staff", "course pass benefit for all staff", "course pass benefits for all staff", "course\u2014pass benefit", "course pass\u2014benefit", "course\u2014pass benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["course pass\u2014benefits", "course\u2013pass benefits", "course pass\u2013benefits", "course pass-benefits", "course-pass-benefits", "course pass-benefits program", "course-pass benefits program", "course-pass benefit program", "course-pass benefit plan", "course-pass benefits plan", "course pass benefit programs", "course pass benefits programs", "course pass benefits-program", "course\u2013pass benefit program", "course\u2014pass benefit program", "a course pass benefit program", "the course pass benefit program", "a course pass benefits program", "course\u2013pass\u2013benefit", "course\u2013pass\u2013benefits", "course\u2014pass\u2014benefit", "course pass benefit for team", "course pass benefits for team", "course pass benefit for the team", "course pass benefits for the team", "including course pass benefit", "including course pass benefits", "includes a course pass benefit", "includes the course pass benefit", "including a course pass benefit", "including the course pass benefit", "your course pass benefit", "course pass benefit packages", "course pass benefit plans", "course pass benefits packages", "course pass benefits plans", "course pass benefit for everyone", "course pass benefits for everyone", "course pass benefit for members", "course pass benefit for workers", "course\u2014pass\u2014benefits", "course pass benefit for team members", "course pass benefits for team members", "course pass benefit for the team members", "course pass benefit for all team members", "course pass benefit for colleagues", "course pass benefits for colleagues", "course pass benefit for teammates", "course pass benefits for teammates", "course pass benefits for workers", "course pass benefit for all workers", "course pass benefit for personnel", "course pass benefits for personnel", "course pass benefits for all workers", "course pass benefit for all colleagues", "course pass benefits for all colleagues", "course pass benefit for all teammates", "course pass benefits for all teammates", "course pass benefit for all personnel", "course pass benefits for all personnel", "course pass benefits for all members", "course pass benefit for all members"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("course pass benefit.").must).toEqual(onlySql);
  expect(post("course  pass benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("course design").must).toEqual([...onlySql, { skill: "course_design", level: 2 }]);
  expect(post("training delivery").must).toEqual([...onlySql, { skill: "training_delivery", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
