import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["lecture pass benefit", "lecture pass benefit program", "lecture pass provided benefit", "lecture pass allowance benefit", "lecture pass stipend benefit", "lecture pass coverage benefit", "lecture pass perk benefit program", "lecture pass access benefit program", "lecture pass benefit provided", "employee lecture pass benefit", "lecture pass benefit program provided", "lecture pass benefits", "lecture pass benefit included", "lecture pass benefit package", "includes lecture pass benefit", "free lecture pass benefit", "lecture pass benefit-program", "lecture-pass benefit-program", "lecture pass benefit plan", "lecture pass benefit offered", "lecture pass benefits program", "lecture pass-benefit", "lecture-pass benefit", "lecture-pass-benefit", "lecture pass-benefit program", "lecture pass benefits package", "employee lecture pass benefits", "lecture pass benefits included", "lecture-pass benefits", "lecture pass benefits plan", "lecture pass benefits offered", "includes lecture pass benefits", "free lecture pass benefits", "a lecture pass benefit", "the lecture pass benefit", "(lecture pass benefit)", "lecture pass benefit?", "lecture pass benefit:", "lecture pass benefits program provided", "lecture\u2013pass benefit", "a lecture pass benefits", "the lecture pass benefits", "free lecture pass benefits program", "includes lecture pass benefit program", "free lecture pass benefit program", "lecture pass benefit available", "lecture pass benefits available", "employee lecture pass benefits program", "our lecture pass benefit", "with lecture pass benefit", "lecture pass\u2013benefit", "lecture pass benefit for employees", "lecture pass benefits for employees", "lecture pass benefit for all employees", "lecture pass benefits for all employees", "lecture pass benefit for staff", "lecture pass benefits for staff", "lecture pass benefit for all staff", "lecture pass benefits for all staff", "lecture\u2014pass benefit", "lecture pass\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["lecture\u2014pass benefits", "lecture pass\u2014benefits", "lecture\u2013pass benefits", "lecture pass\u2013benefits", "lecture pass-benefits", "lecture-pass-benefits", "lecture pass-benefits program", "lecture-pass benefits program", "lecture-pass benefit program", "lecture-pass benefit plan", "lecture-pass benefits plan", "lecture pass benefit programs", "lecture pass benefits programs", "lecture pass benefits-program", "lecture\u2013pass benefit program", "lecture\u2014pass benefit program", "a lecture pass benefit program", "the lecture pass benefit program", "a lecture pass benefits program", "lecture\u2013pass\u2013benefit", "lecture\u2013pass\u2013benefits", "lecture\u2014pass\u2014benefit", "lecture pass benefit for team", "lecture pass benefits for team", "lecture pass benefit for the team", "lecture pass benefits for the team", "including lecture pass benefit", "including lecture pass benefits", "includes a lecture pass benefit", "includes the lecture pass benefit", "including a lecture pass benefit", "including the lecture pass benefit", "your lecture pass benefit", "lecture pass benefit packages", "lecture pass benefit plans", "lecture pass benefits packages", "lecture pass benefits plans", "lecture pass benefit for everyone", "lecture pass benefits for everyone", "lecture pass benefit for members", "lecture pass benefit for workers", "lecture\u2014pass\u2014benefits", "lecture pass benefit for team members", "lecture pass benefits for team members", "lecture pass benefit for colleagues", "lecture pass benefits for colleagues", "lecture pass benefit for teammates", "lecture pass benefits for teammates", "lecture pass benefits for workers", "lecture pass benefit for all workers", "lecture pass benefit for personnel", "lecture pass benefits for personnel", "lecture pass benefits for all workers", "lecture pass benefit for all colleagues", "lecture pass benefits for all colleagues", "lecture pass benefit for all teammates", "lecture pass benefits for all teammates", "lecture pass benefit for all personnel", "lecture pass benefits for all personnel", "lecture pass benefits for all members", "lecture pass benefit for all members"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("lecture pass benefit.").must).toEqual(onlySql);
  expect(post("lecture  pass benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("course design").must).toEqual([...onlySql, { skill: "course_design", level: 2 }]);
  expect(post("training delivery").must).toEqual([...onlySql, { skill: "training_delivery", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
