import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["mentoring credit benefit", "mentoring credit benefit program", "mentoring credit provided benefit", "mentoring credit allowance benefit", "mentoring credit stipend benefit", "mentoring credit coverage benefit", "mentoring credit perk benefit program", "mentoring credit access benefit program", "mentoring credit benefit provided", "employee mentoring credit benefit", "mentoring credit benefits", "mentoring credit benefit included", "mentoring credit benefit package", "includes mentoring credit benefit", "free mentoring credit benefit", "mentoring credit benefit-program", "mentoring-credit benefit-program", "mentoring credit benefit plan", "mentoring credit benefit offered", "mentoring credit benefits program", "mentoring credit-benefit", "mentoring-credit benefit", "mentoring-credit-benefit", "mentoring credit-benefit program", "mentoring credit benefits package", "employee mentoring credit benefits", "mentoring credit benefits included", "mentoring-credit benefits", "mentoring credit benefits plan", "mentoring credit benefits offered", "includes mentoring credit benefits", "free mentoring credit benefits", "a mentoring credit benefit", "the mentoring credit benefit", "(mentoring credit benefit)", "mentoring credit benefit?", "mentoring credit benefit:", "mentoring\u2013credit benefit", "a mentoring credit benefits", "the mentoring credit benefits", "free mentoring credit benefits program", "free mentoring credit benefit program", "mentoring credit benefit available", "mentoring credit benefits available", "our mentoring credit benefit", "with mentoring credit benefit", "mentoring credit\u2013benefit", "mentoring credit benefit for employees", "mentoring credit benefits for employees", "mentoring credit benefit for staff", "mentoring credit benefits for staff", "mentoring credit benefit for all staff", "mentoring credit benefits for all staff", "mentoring\u2014credit benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["mentoring credit\u2014benefit", "mentoring\u2014credit benefits", "mentoring credit\u2014benefits", "mentoring\u2013credit benefits", "mentoring credit\u2013benefits", "mentoring credit-benefits", "mentoring-credit-benefits", "mentoring credit-benefits program", "mentoring-credit benefits program", "mentoring credit benefit for all employees", "mentoring credit benefits for all employees", "mentoring-credit benefit program", "mentoring-credit benefit plan", "mentoring-credit benefits plan", "mentoring credit benefit programs", "mentoring credit benefits programs", "mentoring credit benefits-program", "mentoring\u2013credit benefit program", "mentoring\u2014credit benefit program", "a mentoring credit benefit program", "the mentoring credit benefit program", "a mentoring credit benefits program", "mentoring\u2013credit\u2013benefit", "mentoring\u2013credit\u2013benefits", "mentoring\u2014credit\u2014benefit", "mentoring credit benefit for team", "mentoring credit benefits for team", "mentoring credit benefit for the team", "mentoring credit benefits for the team", "including mentoring credit benefit", "including mentoring credit benefits", "includes a mentoring credit benefit", "includes the mentoring credit benefit", "including a mentoring credit benefit", "including the mentoring credit benefit", "your mentoring credit benefit", "mentoring credit benefit packages", "mentoring credit benefit plans", "mentoring credit benefits packages", "mentoring credit benefits plans", "mentoring credit benefit for everyone", "mentoring credit benefits for everyone", "mentoring credit benefit for members", "mentoring credit benefit for workers", "mentoring\u2014credit\u2014benefits", "mentoring credit benefit for colleagues", "mentoring credit benefits for colleagues", "mentoring credit benefit for teammates", "mentoring credit benefits for teammates", "mentoring credit benefits for workers", "mentoring credit benefit for all workers", "mentoring credit benefit for personnel", "mentoring credit benefits for personnel", "mentoring credit benefit for all members"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("mentoring credit benefit.").must).toEqual(onlySql);
  expect(post("mentoring  credit benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("course design").must).toEqual([...onlySql, { skill: "course_design", level: 2 }]);
  expect(post("training delivery").must).toEqual([...onlySql, { skill: "training_delivery", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
