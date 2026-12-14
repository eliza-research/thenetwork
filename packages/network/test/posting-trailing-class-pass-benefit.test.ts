import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["class pass benefit", "class pass benefit program", "class pass provided benefit", "class pass allowance benefit", "class pass stipend benefit", "class pass coverage benefit", "class pass perk benefit program", "class pass access benefit program", "class pass benefit provided", "employee class pass benefit", "class pass benefit program provided", "class pass benefits", "class pass benefit included", "class pass benefit package", "includes class pass benefit", "free class pass benefit", "class pass benefit-program", "class-pass benefit-program", "class pass benefit plan", "class pass benefit offered", "class pass benefits program", "class pass-benefit", "class-pass benefit", "class-pass-benefit", "class pass-benefit program", "class pass benefits package", "employee class pass benefits", "class pass benefits included", "class-pass benefits", "class pass benefits plan", "class pass benefits offered", "includes class pass benefits", "free class pass benefits", "a class pass benefit", "the class pass benefit", "(class pass benefit)", "class pass benefit?", "class pass benefit:", "class pass benefits program provided", "class\u2013pass benefit", "a class pass benefits", "the class pass benefits", "free class pass benefits program", "includes class pass benefit program", "free class pass benefit program", "class pass benefit available", "class pass benefits available", "employee class pass benefits program", "our class pass benefit", "with class pass benefit", "class pass\u2013benefit", "class pass benefit for employees", "class pass benefit for team members", "class pass benefits for team members", "class pass benefit for the team members", "class pass benefits for the team members", "class pass benefit for all team members", "class pass benefit for colleagues", "class pass benefits for colleagues", "class pass benefit for teammates", "class pass benefits for teammates", "class pass benefits for workers", "class pass benefit for all workers", "class pass benefit for personnel", "class pass benefits for personnel"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["class pass benefits for employees", "class pass benefit for all employees", "class pass benefits for all employees", "class pass benefit for staff", "class pass benefits for staff", "class pass benefit for all staff", "class pass benefits for all staff", "class\u2014pass benefit", "class pass\u2014benefit", "class\u2014pass benefits", "class pass\u2014benefits", "class\u2013pass benefits", "class pass\u2013benefits", "class pass-benefits", "class-pass-benefits", "class pass-benefits program", "class-pass benefits program", "class-pass benefit program", "class-pass benefit plan", "class-pass benefits plan", "class pass benefit programs", "class pass benefits programs", "class pass benefits-program", "class\u2013pass benefit program", "class\u2014pass benefit program", "a class pass benefit program", "the class pass benefit program", "a class pass benefits program", "class\u2013pass\u2013benefit", "class\u2013pass\u2013benefits", "class\u2014pass\u2014benefit", "class pass benefit for team", "class pass benefits for team", "class pass benefit for the team", "class pass benefits for the team", "including class pass benefit", "including class pass benefits", "includes a class pass benefit", "includes the class pass benefit", "including a class pass benefit", "including the class pass benefit", "your class pass benefit", "class pass benefit packages", "class pass benefit plans", "class pass benefits packages", "class pass benefits plans", "class pass benefit for everyone", "class pass benefits for everyone", "class pass benefit for members", "class pass benefit for workers", "class\u2014pass\u2014benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("class pass benefit.").must).toEqual(onlySql);
  expect(post("class  pass benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("course design").must).toEqual([...onlySql, { skill: "course_design", level: 2 }]);
  expect(post("training delivery").must).toEqual([...onlySql, { skill: "training_delivery", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
