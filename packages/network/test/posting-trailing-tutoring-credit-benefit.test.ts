import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["tutoring credit benefit", "tutoring credit benefit program", "tutoring credit provided benefit", "tutoring credit allowance benefit", "tutoring credit stipend benefit", "tutoring credit coverage benefit", "tutoring credit perk benefit program", "tutoring credit access benefit program", "tutoring credit benefit provided", "employee tutoring credit benefit", "tutoring credit benefit program provided", "tutoring credit benefits", "tutoring credit benefit included", "tutoring credit benefit package", "includes tutoring credit benefit", "free tutoring credit benefit", "tutoring credit benefit-program", "tutoring-credit benefit-program", "tutoring credit benefit plan", "tutoring credit benefit offered", "tutoring credit benefits program", "tutoring credit-benefit", "tutoring-credit benefit", "tutoring-credit-benefit", "tutoring credit-benefit program", "tutoring credit benefits package", "employee tutoring credit benefits", "tutoring credit benefits included", "tutoring-credit benefits", "tutoring credit benefits plan", "tutoring credit benefits offered", "includes tutoring credit benefits", "free tutoring credit benefits", "a tutoring credit benefit", "the tutoring credit benefit", "(tutoring credit benefit)", "tutoring credit benefit?", "tutoring credit benefit:", "tutoring\u2013credit benefit", "a tutoring credit benefits", "the tutoring credit benefits", "free tutoring credit benefits program", "includes tutoring credit benefit program", "free tutoring credit benefit program", "tutoring credit benefit available", "tutoring credit benefits available", "our tutoring credit benefit", "with tutoring credit benefit", "tutoring credit\u2013benefit", "tutoring credit benefit for employees", "tutoring credit benefits for employees", "tutoring credit benefit for staff", "tutoring credit benefits for staff", "tutoring credit benefit for all staff", "tutoring credit benefits for all staff", "tutoring\u2014credit benefit", "tutoring credit\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["tutoring\u2014credit benefits", "tutoring credit\u2014benefits", "tutoring\u2013credit benefits", "tutoring credit\u2013benefits", "tutoring credit-benefits", "tutoring-credit-benefits", "tutoring credit-benefits program", "tutoring-credit benefits program", "tutoring credit benefit for all employees", "tutoring credit benefits for all employees", "tutoring-credit benefit program", "tutoring-credit benefit plan", "tutoring-credit benefits plan", "tutoring credit benefit programs", "tutoring credit benefits programs", "tutoring credit benefits-program", "tutoring\u2013credit benefit program", "tutoring\u2014credit benefit program", "a tutoring credit benefit program", "the tutoring credit benefit program", "a tutoring credit benefits program", "tutoring\u2013credit\u2013benefit", "tutoring\u2013credit\u2013benefits", "tutoring\u2014credit\u2014benefit", "tutoring credit benefit for team", "tutoring credit benefits for team", "tutoring credit benefit for the team", "tutoring credit benefits for the team", "including tutoring credit benefit", "including tutoring credit benefits", "includes a tutoring credit benefit", "includes the tutoring credit benefit", "including a tutoring credit benefit", "including the tutoring credit benefit", "your tutoring credit benefit", "tutoring credit benefit packages", "tutoring credit benefit plans", "tutoring credit benefits packages", "tutoring credit benefits plans", "tutoring credit benefit for everyone", "tutoring credit benefits for everyone", "tutoring credit benefit for members", "tutoring credit benefit for workers", "tutoring\u2014credit\u2014benefits", "tutoring credit benefit for team members", "tutoring credit benefit for colleagues", "tutoring credit benefits for colleagues", "tutoring credit benefit for teammates", "tutoring credit benefits for teammates", "tutoring credit benefits for workers", "tutoring credit benefit for all workers", "tutoring credit benefit for personnel", "tutoring credit benefits for personnel", "tutoring credit benefits for all workers", "tutoring credit benefits for all members", "tutoring credit benefit for all members"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("tutoring credit benefit.").must).toEqual(onlySql);
  expect(post("tutoring  credit benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("course design").must).toEqual([...onlySql, { skill: "course_design", level: 2 }]);
  expect(post("training delivery").must).toEqual([...onlySql, { skill: "training_delivery", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
