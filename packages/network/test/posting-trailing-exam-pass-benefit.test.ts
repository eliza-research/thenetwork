import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["exam pass benefit", "exam pass benefit program", "exam pass provided benefit", "exam pass allowance benefit", "exam pass stipend benefit", "exam pass coverage benefit", "exam pass perk benefit program", "exam pass access benefit program", "exam pass benefit provided", "employee exam pass benefit", "exam pass benefit program provided", "exam pass benefits", "exam pass benefit included", "exam pass benefit package", "includes exam pass benefit", "free exam pass benefit", "exam pass benefit-program", "exam-pass benefit-program", "exam pass benefit plan", "exam pass benefit offered", "exam pass benefits program", "exam pass-benefit", "exam-pass benefit", "exam-pass-benefit", "exam pass-benefit program", "exam pass benefits package", "employee exam pass benefits", "exam pass benefits included", "exam-pass benefits", "exam pass benefits plan", "exam pass benefits offered", "includes exam pass benefits", "free exam pass benefits", "a exam pass benefit", "the exam pass benefit", "(exam pass benefit)", "exam pass benefit?", "exam pass benefit:", "exam pass benefits program provided", "exam\u2013pass benefit", "a exam pass benefits", "the exam pass benefits", "free exam pass benefits program", "includes exam pass benefit program", "free exam pass benefit program", "exam pass benefit available", "exam pass benefits available", "employee exam pass benefits program", "our exam pass benefit", "with exam pass benefit", "exam pass\u2013benefit", "exam pass benefit for employees", "exam pass benefits for employees", "exam pass benefit for all employees", "exam pass benefits for all employees", "exam pass benefit for staff", "exam pass benefits for staff", "exam pass benefit for all staff", "exam pass benefits for all staff", "exam\u2014pass benefit", "exam pass\u2014benefit", "exam\u2014pass benefits", "exam pass\u2014benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["exam\u2013pass benefits", "exam pass\u2013benefits", "exam pass-benefits", "exam-pass-benefits", "exam pass-benefits program", "exam-pass benefits program", "exam-pass benefit program", "exam-pass benefit plan", "exam-pass benefits plan", "exam pass benefit programs", "exam pass benefits programs", "exam pass benefits-program", "exam\u2013pass benefit program", "exam\u2014pass benefit program", "a exam pass benefit program", "the exam pass benefit program", "a exam pass benefits program", "exam\u2013pass\u2013benefit", "exam\u2013pass\u2013benefits", "exam\u2014pass\u2014benefit", "exam pass benefit for team", "exam pass benefits for team", "exam pass benefit for the team", "exam pass benefits for the team", "including exam pass benefit", "including exam pass benefits", "includes a exam pass benefit", "includes the exam pass benefit", "including a exam pass benefit", "including the exam pass benefit", "your exam pass benefit", "exam pass benefit packages", "exam pass benefit plans", "exam pass benefits packages", "exam pass benefits plans", "exam pass benefit for everyone", "exam pass benefits for everyone", "exam pass benefit for members", "exam pass benefit for workers", "exam\u2014pass\u2014benefits", "exam pass benefit for team members", "exam pass benefits for team members", "exam pass benefit for the team members", "exam pass benefits for the team members", "exam pass benefit for all team members", "exam pass benefit for colleagues", "exam pass benefits for colleagues", "exam pass benefit for teammates", "exam pass benefits for teammates", "exam pass benefits for workers", "exam pass benefit for all workers", "exam pass benefit for personnel", "exam pass benefits for personnel", "exam pass benefits for all workers", "exam pass benefits for all team members", "exam pass benefit for all colleagues", "exam pass benefits for all colleagues", "exam pass benefit for all teammates", "exam pass benefits for all teammates", "exam pass benefit for all personnel", "exam pass benefits for all personnel", "exam pass benefits for all members", "exam pass benefit for all members"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("exam pass benefit.").must).toEqual(onlySql);
  expect(post("exam  pass benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("course design").must).toEqual([...onlySql, { skill: "course_design", level: 2 }]);
  expect(post("training delivery").must).toEqual([...onlySql, { skill: "training_delivery", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
