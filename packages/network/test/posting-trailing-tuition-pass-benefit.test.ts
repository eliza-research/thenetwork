import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["tuition pass benefit", "tuition pass benefit program", "tuition pass provided benefit", "tuition pass allowance benefit", "tuition pass stipend benefit", "tuition pass coverage benefit", "tuition pass perk benefit program", "tuition pass access benefit program", "tuition pass benefit provided", "employee tuition pass benefit", "tuition pass benefit program provided", "tuition pass benefits", "tuition pass benefit included", "tuition pass benefit package", "includes tuition pass benefit", "free tuition pass benefit", "tuition pass benefit-program", "tuition-pass benefit-program", "tuition pass benefit plan", "tuition pass benefit offered", "tuition pass benefits program", "tuition pass-benefit", "tuition-pass benefit", "tuition-pass-benefit", "tuition pass-benefit program", "tuition pass benefits package", "employee tuition pass benefits", "tuition pass benefits included", "tuition-pass benefits", "tuition pass benefits plan", "tuition pass benefits offered", "includes tuition pass benefits", "free tuition pass benefits", "a tuition pass benefit", "the tuition pass benefit", "(tuition pass benefit)", "tuition pass benefit?", "tuition pass benefit:", "tuition pass benefits program provided", "tuition\u2013pass benefit", "a tuition pass benefits", "the tuition pass benefits", "free tuition pass benefits program", "includes tuition pass benefit program", "free tuition pass benefit program", "tuition pass benefit available", "tuition pass benefits available", "employee tuition pass benefits program", "our tuition pass benefit", "with tuition pass benefit", "tuition pass\u2013benefit", "tuition pass benefit for employees", "tuition pass benefits for employees", "tuition pass benefit for all employees", "tuition pass benefits for all employees", "tuition pass benefit for staff", "tuition pass benefits for staff", "tuition pass benefit for all staff", "tuition pass benefits for all staff", "tuition\u2014pass benefit", "tuition pass\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["tuition\u2014pass benefits", "tuition pass\u2014benefits", "tuition\u2013pass benefits", "tuition pass\u2013benefits", "tuition pass-benefits", "tuition-pass-benefits", "tuition pass-benefits program", "tuition-pass benefits program", "tuition-pass benefit program", "tuition-pass benefit plan", "tuition-pass benefits plan", "tuition pass benefit programs", "tuition pass benefits programs", "tuition pass benefits-program", "tuition\u2013pass benefit program", "tuition\u2014pass benefit program", "a tuition pass benefit program", "the tuition pass benefit program", "a tuition pass benefits program", "tuition\u2013pass\u2013benefit", "tuition\u2013pass\u2013benefits", "tuition\u2014pass\u2014benefit", "tuition pass benefit for team", "tuition pass benefits for team", "tuition pass benefit for the team", "tuition pass benefits for the team", "including tuition pass benefit", "including tuition pass benefits", "includes a tuition pass benefit", "includes the tuition pass benefit", "including a tuition pass benefit", "including the tuition pass benefit", "your tuition pass benefit", "tuition pass benefit packages", "tuition pass benefit plans", "tuition pass benefits packages", "tuition pass benefits plans", "tuition pass benefit for everyone", "tuition pass benefits for everyone", "tuition pass benefit for members", "tuition pass benefit for workers", "tuition\u2014pass\u2014benefits", "tuition pass benefit for team members", "tuition pass benefits for team members", "tuition pass benefit for colleagues", "tuition pass benefits for colleagues", "tuition pass benefit for teammates", "tuition pass benefits for teammates", "tuition pass benefits for workers", "tuition pass benefit for all workers", "tuition pass benefit for personnel", "tuition pass benefits for personnel", "tuition pass benefits for all workers", "tuition pass benefit for all colleagues", "tuition pass benefits for all colleagues", "tuition pass benefit for all teammates", "tuition pass benefits for all teammates", "tuition pass benefit for all personnel", "tuition pass benefits for all personnel", "tuition pass benefits for all members", "tuition pass benefit for all members"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("tuition pass benefit.").must).toEqual(onlySql);
  expect(post("tuition  pass benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("course design").must).toEqual([...onlySql, { skill: "course_design", level: 2 }]);
  expect(post("training delivery").must).toEqual([...onlySql, { skill: "training_delivery", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
