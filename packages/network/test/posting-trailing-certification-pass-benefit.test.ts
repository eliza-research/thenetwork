import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["certification pass benefit", "certification pass benefit program", "certification pass provided benefit", "certification pass allowance benefit", "certification pass stipend benefit", "certification pass coverage benefit", "certification pass perk benefit program", "certification pass benefit provided", "employee certification pass benefit", "certification pass benefits", "certification pass benefit included", "certification pass benefit package", "includes certification pass benefit", "free certification pass benefit", "certification pass benefit-program", "certification-pass benefit-program", "certification pass benefit plan", "certification pass benefit offered", "certification pass benefits program", "certification pass-benefit", "certification-pass benefit", "certification-pass-benefit", "certification pass-benefit program", "certification pass benefits package", "employee certification pass benefits", "certification pass benefits included", "certification-pass benefits", "certification pass benefits plan", "certification pass benefits offered", "includes certification pass benefits", "free certification pass benefits", "a certification pass benefit", "the certification pass benefit", "(certification pass benefit)", "certification pass benefit?", "certification pass benefit:", "certification\u2013pass benefit", "a certification pass benefits", "the certification pass benefits", "free certification pass benefits program", "free certification pass benefit program", "certification pass benefit available", "certification pass benefits available", "our certification pass benefit", "with certification pass benefit", "certification pass\u2013benefit", "certification pass benefit for employees", "certification pass benefit for staff", "certification pass benefits for staff", "certification pass benefit for all staff"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["certification\u2014pass benefit", "certification pass\u2014benefit", "certification\u2014pass benefits", "certification pass\u2014benefits", "certification\u2013pass benefits", "certification pass\u2013benefits", "certification pass-benefits", "certification-pass-benefits", "certification pass-benefits program", "certification-pass benefits program", "certification pass benefit for all employees", "certification pass benefits for all employees", "certification-pass benefit program", "certification-pass benefit plan", "certification-pass benefits plan", "certification pass benefit programs", "certification pass benefits programs", "certification pass benefits-program", "certification\u2013pass benefit program", "certification\u2014pass benefit program", "a certification pass benefit program", "the certification pass benefit program", "a certification pass benefits program", "certification\u2013pass\u2013benefit", "certification\u2013pass\u2013benefits", "certification\u2014pass\u2014benefit", "certification pass benefit for team", "certification pass benefits for team", "certification pass benefit for the team", "certification pass benefits for the team", "including certification pass benefit", "including certification pass benefits", "includes a certification pass benefit", "includes the certification pass benefit", "including a certification pass benefit", "including the certification pass benefit", "your certification pass benefit", "certification pass benefit packages", "certification pass benefit plans", "certification pass benefits packages", "certification pass benefits plans", "certification pass benefit for everyone", "certification pass benefits for everyone", "certification pass benefit for members", "certification pass benefit for workers", "certification\u2014pass\u2014benefits", "certification pass benefit for teammates", "certification pass benefits for workers", "certification pass benefit for personnel"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("certification pass benefit.").must).toEqual(onlySql);
  expect(post("certification  pass benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("course design").must).toEqual([...onlySql, { skill: "course_design", level: 2 }]);
  expect(post("training delivery").must).toEqual([...onlySql, { skill: "training_delivery", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
