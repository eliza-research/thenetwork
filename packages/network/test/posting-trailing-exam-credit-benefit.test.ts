import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["exam credit benefit", "exam credit benefit program", "exam credit provided benefit", "exam credit allowance benefit", "exam credit stipend benefit", "exam credit coverage benefit", "exam credit perk benefit program", "exam credit access benefit program", "exam credit benefit provided", "employee exam credit benefit", "exam credit benefit program provided", "exam credit benefits", "exam credit benefit included", "exam credit benefit package", "includes exam credit benefit", "free exam credit benefit", "exam credit benefit-program", "exam-credit benefit-program", "exam credit benefit plan", "exam credit benefit offered", "exam credit benefits program", "exam credit-benefit", "exam-credit benefit", "exam-credit-benefit", "exam credit-benefit program", "exam credit benefits package", "employee exam credit benefits", "exam credit benefits included", "exam-credit benefits", "exam credit benefits plan", "exam credit benefits offered", "includes exam credit benefits", "free exam credit benefits", "a exam credit benefit", "the exam credit benefit", "(exam credit benefit)", "exam credit benefit?", "exam credit benefit:", "exam credit benefits program provided", "exam\u2013credit benefit", "a exam credit benefits", "the exam credit benefits", "free exam credit benefits program", "includes exam credit benefit program", "free exam credit benefit program", "exam credit benefit available", "exam credit benefits available", "employee exam credit benefits program", "our exam credit benefit", "with exam credit benefit", "exam credit\u2013benefit", "exam credit benefit for employees", "exam credit benefits for employees", "exam credit benefit for all employees", "exam credit benefits for all employees", "exam credit benefit for staff", "exam credit benefits for staff", "exam credit benefit for all staff", "exam credit benefits for all workers", "exam credit benefit for all colleagues", "exam credit benefits for all colleagues", "exam credit benefit for all teammates", "exam credit benefits for all teammates", "exam credit benefit for all personnel", "exam credit benefits for all personnel", "exam credit benefits for all members", "exam credit benefit for all members"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["exam credit benefits for all staff", "exam\u2014credit benefit", "exam credit\u2014benefit", "exam\u2014credit benefits", "exam credit\u2014benefits", "exam\u2013credit benefits", "exam credit\u2013benefits", "exam credit-benefits", "exam-credit-benefits", "exam credit-benefits program", "exam-credit benefits program", "exam-credit benefit program", "exam-credit benefit plan", "exam-credit benefits plan", "exam credit benefit programs", "exam credit benefits programs", "exam credit benefits-program", "exam\u2013credit benefit program", "exam\u2014credit benefit program", "a exam credit benefit program", "the exam credit benefit program", "a exam credit benefits program", "exam\u2013credit\u2013benefit", "exam\u2013credit\u2013benefits", "exam\u2014credit\u2014benefit", "exam credit benefit for team", "exam credit benefits for team", "exam credit benefit for the team", "exam credit benefits for the team", "including exam credit benefit", "including exam credit benefits", "includes a exam credit benefit", "includes the exam credit benefit", "including a exam credit benefit", "including the exam credit benefit", "your exam credit benefit", "exam credit benefit packages", "exam credit benefit plans", "exam credit benefits packages", "exam credit benefits plans", "exam credit benefit for everyone", "exam credit benefits for everyone", "exam credit benefit for members", "exam credit benefit for workers", "exam\u2014credit\u2014benefits", "exam credit benefit for team members", "exam credit benefits for team members", "exam credit benefit for the team members", "exam credit benefit for all team members", "exam credit benefit for colleagues", "exam credit benefits for colleagues", "exam credit benefit for teammates", "exam credit benefits for teammates", "exam credit benefits for workers", "exam credit benefit for all workers", "exam credit benefit for personnel", "exam credit benefits for personnel"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("exam credit benefit.").must).toEqual(onlySql);
  expect(post("exam  credit benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("course design").must).toEqual([...onlySql, { skill: "course_design", level: 2 }]);
  expect(post("training delivery").must).toEqual([...onlySql, { skill: "training_delivery", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
