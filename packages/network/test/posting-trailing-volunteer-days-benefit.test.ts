import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["volunteer days benefit", "volunteer days benefit program", "volunteer days provided benefit", "volunteer days allowance benefit", "volunteer days stipend benefit", "volunteer days coverage benefit", "volunteer days perk benefit program", "volunteer days access benefit program", "volunteer days benefit provided", "employee volunteer days benefit", "volunteer days benefit program provided", "volunteer days benefits", "volunteer days benefit included", "volunteer days benefit package", "includes volunteer days benefit", "free volunteer days benefit", "volunteer days benefit-program", "volunteer-days benefit-program", "volunteer days benefit plan", "volunteer days benefit offered", "volunteer days benefits program", "volunteer days-benefit", "volunteer-days benefit", "volunteer-days-benefit", "volunteer days-benefit program", "volunteer days benefits package", "employee volunteer days benefits", "volunteer days benefits included", "volunteer-days benefits", "volunteer days benefits plan", "volunteer days benefits offered", "includes volunteer days benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free volunteer days benefits", "a volunteer days benefit", "the volunteer days benefit", "(volunteer days benefit)", "volunteer days benefit?", "volunteer days benefit:", "volunteer days benefits program provided", "volunteer\u2013days benefit", "a volunteer days benefits", "the volunteer days benefits", "free volunteer days benefits program", "includes volunteer days benefit program", "free volunteer days benefit program", "volunteer days benefit available", "volunteer days benefits available", "employee volunteer days benefits program", "our volunteer days benefit", "with volunteer days benefit", "volunteer days\u2013benefit", "volunteer days benefit for employees", "volunteer days benefits for employees", "volunteer days benefit for all employees", "volunteer days benefit for staff", "volunteer days benefits for staff", "volunteer days benefit for all staff", "volunteer days benefits for all staff", "volunteer\u2014days benefit", "volunteer days\u2014benefit", "volunteer\u2014days benefits", "volunteer days\u2014benefits", "volunteer\u2013days benefits", "volunteer days\u2013benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("volunteer days benefit.").must).toEqual(onlySql);
  expect(post("volunteer  days benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
