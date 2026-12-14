import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["seminar credit benefit", "seminar credit benefit program", "seminar credit provided benefit", "seminar credit allowance benefit", "seminar credit stipend benefit", "seminar credit coverage benefit", "seminar credit perk benefit program", "seminar credit access benefit program", "seminar credit benefit provided", "employee seminar credit benefit", "seminar credit benefit program provided", "seminar credit benefits", "seminar credit benefit included", "seminar credit benefit package", "includes seminar credit benefit", "free seminar credit benefit", "seminar credit benefit-program", "seminar-credit benefit-program", "seminar credit benefit plan", "seminar credit benefit offered", "seminar credit benefits program", "seminar credit-benefit", "seminar-credit benefit", "seminar-credit-benefit", "seminar credit-benefit program", "seminar credit benefits package", "employee seminar credit benefits", "seminar credit benefits included", "seminar-credit benefits", "seminar credit benefits plan", "seminar credit benefits offered", "includes seminar credit benefits", "free seminar credit benefits", "a seminar credit benefit", "the seminar credit benefit", "(seminar credit benefit)", "seminar credit benefit?", "seminar credit benefit:", "seminar credit benefits program provided", "seminar\u2013credit benefit", "a seminar credit benefits", "the seminar credit benefits", "free seminar credit benefits program", "includes seminar credit benefit program", "free seminar credit benefit program", "seminar credit benefit available", "seminar credit benefits available", "employee seminar credit benefits program", "our seminar credit benefit", "with seminar credit benefit", "seminar credit\u2013benefit", "seminar credit benefit for employees", "seminar credit benefits for employees", "seminar credit benefit for all employees", "seminar credit benefit for staff", "seminar credit benefits for staff", "seminar credit benefit for all staff", "seminar credit benefits for all workers", "seminar credit benefit for all teammates", "seminar credit benefit for all personnel", "seminar credit benefits for all members", "seminar credit benefit for all members"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["seminar credit benefits for all staff", "seminar\u2014credit benefit", "seminar credit\u2014benefit", "seminar\u2014credit benefits", "seminar credit\u2014benefits", "seminar\u2013credit benefits", "seminar credit\u2013benefits", "seminar credit-benefits", "seminar-credit-benefits", "seminar credit-benefits program", "seminar-credit benefits program", "seminar credit benefits for all employees", "seminar-credit benefit program", "seminar-credit benefit plan", "seminar-credit benefits plan", "seminar credit benefit programs", "seminar credit benefits programs", "seminar credit benefits-program", "seminar\u2013credit benefit program", "seminar\u2014credit benefit program", "a seminar credit benefit program", "the seminar credit benefit program", "a seminar credit benefits program", "seminar\u2013credit\u2013benefit", "seminar\u2013credit\u2013benefits", "seminar\u2014credit\u2014benefit", "seminar credit benefit for team", "seminar credit benefits for team", "seminar credit benefit for the team", "seminar credit benefits for the team", "including seminar credit benefit", "including seminar credit benefits", "includes a seminar credit benefit", "includes the seminar credit benefit", "including a seminar credit benefit", "including the seminar credit benefit", "your seminar credit benefit", "seminar credit benefit packages", "seminar credit benefit plans", "seminar credit benefits packages", "seminar credit benefits plans", "seminar credit benefit for everyone", "seminar credit benefits for everyone", "seminar credit benefit for members", "seminar credit benefit for workers", "seminar\u2014credit\u2014benefits", "seminar credit benefit for team members", "seminar credit benefits for team members", "seminar credit benefit for colleagues", "seminar credit benefits for colleagues", "seminar credit benefit for teammates", "seminar credit benefits for teammates", "seminar credit benefits for workers", "seminar credit benefit for all workers", "seminar credit benefit for personnel", "seminar credit benefits for personnel"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("seminar credit benefit.").must).toEqual(onlySql);
  expect(post("seminar  credit benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("course design").must).toEqual([...onlySql, { skill: "course_design", level: 2 }]);
  expect(post("training delivery").must).toEqual([...onlySql, { skill: "training_delivery", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
