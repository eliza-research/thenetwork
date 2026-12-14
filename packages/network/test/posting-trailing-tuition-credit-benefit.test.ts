import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["tuition credit benefit", "tuition credit benefit program", "tuition credit provided benefit", "tuition credit allowance benefit", "tuition credit stipend benefit", "tuition credit coverage benefit", "tuition credit perk benefit program", "tuition credit access benefit program", "tuition credit benefit provided", "employee tuition credit benefit", "tuition credit benefit program provided", "tuition credit benefits", "tuition credit benefit included", "tuition credit benefit package", "includes tuition credit benefit", "free tuition credit benefit", "tuition credit benefit-program", "tuition-credit benefit-program", "tuition credit benefit plan", "tuition credit benefit offered", "tuition credit benefits program", "tuition credit-benefit", "tuition-credit benefit", "tuition-credit-benefit", "tuition credit-benefit program", "tuition credit benefits package", "employee tuition credit benefits", "tuition credit benefits included", "tuition-credit benefits", "tuition credit benefits plan", "tuition credit benefits offered", "includes tuition credit benefits", "free tuition credit benefits", "a tuition credit benefit", "the tuition credit benefit", "(tuition credit benefit)", "tuition credit benefit?", "tuition credit benefit:", "tuition credit benefits program provided", "tuition\u2013credit benefit", "a tuition credit benefits", "the tuition credit benefits", "free tuition credit benefits program", "includes tuition credit benefit program", "free tuition credit benefit program", "tuition credit benefit available", "tuition credit benefits available", "employee tuition credit benefits program", "our tuition credit benefit", "with tuition credit benefit", "tuition credit\u2013benefit", "tuition credit benefit for employees", "tuition credit benefit for team members", "tuition credit benefits for team members", "tuition credit benefit for colleagues", "tuition credit benefits for colleagues", "tuition credit benefit for teammates", "tuition credit benefits for teammates", "tuition credit benefits for workers", "tuition credit benefit for all workers", "tuition credit benefit for personnel", "tuition credit benefits for personnel"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["tuition credit benefits for employees", "tuition credit benefit for all employees", "tuition credit benefit for staff", "tuition credit benefits for staff", "tuition credit benefit for all staff", "tuition credit benefits for all staff", "tuition\u2014credit benefit", "tuition credit\u2014benefit", "tuition\u2014credit benefits", "tuition credit\u2014benefits", "tuition\u2013credit benefits", "tuition credit\u2013benefits", "tuition credit-benefits", "tuition-credit-benefits", "tuition credit-benefits program", "tuition-credit benefits program", "tuition credit benefits for all employees", "tuition-credit benefit program", "tuition-credit benefit plan", "tuition-credit benefits plan", "tuition credit benefit programs", "tuition credit benefits programs", "tuition credit benefits-program", "tuition\u2013credit benefit program", "tuition\u2014credit benefit program", "a tuition credit benefit program", "the tuition credit benefit program", "a tuition credit benefits program", "tuition\u2013credit\u2013benefit", "tuition\u2013credit\u2013benefits", "tuition\u2014credit\u2014benefit", "tuition credit benefit for team", "tuition credit benefits for team", "tuition credit benefit for the team", "tuition credit benefits for the team", "including tuition credit benefit", "including tuition credit benefits", "includes a tuition credit benefit", "includes the tuition credit benefit", "including a tuition credit benefit", "including the tuition credit benefit", "your tuition credit benefit", "tuition credit benefit packages", "tuition credit benefit plans", "tuition credit benefits packages", "tuition credit benefits plans", "tuition credit benefit for everyone", "tuition credit benefits for everyone", "tuition credit benefit for members", "tuition credit benefit for workers", "tuition\u2014credit\u2014benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("tuition credit benefit.").must).toEqual(onlySql);
  expect(post("tuition  credit benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("course design").must).toEqual([...onlySql, { skill: "course_design", level: 2 }]);
  expect(post("training delivery").must).toEqual([...onlySql, { skill: "training_delivery", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
