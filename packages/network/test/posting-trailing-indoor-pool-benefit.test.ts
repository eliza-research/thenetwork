import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["indoor pool benefit", "indoor pool benefit program", "indoor pool provided benefit", "indoor pool allowance benefit", "indoor pool stipend benefit", "indoor pool coverage benefit", "indoor pool perk benefit program", "indoor pool access benefit program", "indoor pool benefit provided", "employee indoor pool benefit", "indoor pool benefit program provided", "indoor pool benefits", "indoor pool benefit included", "indoor pool benefit package", "includes indoor pool benefit", "free indoor pool benefit", "indoor pool benefit-program", "indoor-pool benefit-program", "indoor pool benefit plan", "indoor pool benefit offered", "indoor pool benefits program", "indoor pool-benefit", "indoor-pool benefit", "indoor-pool-benefit", "indoor pool-benefit program", "indoor pool benefits package", "employee indoor pool benefits", "indoor pool benefits included", "indoor-pool benefits", "indoor pool benefits plan", "indoor pool benefits offered", "includes indoor pool benefits", "free indoor pool benefits", "a indoor pool benefit", "the indoor pool benefit", "(indoor pool benefit)", "indoor pool benefit?", "indoor pool benefit:", "indoor pool benefits program provided", "indoor\u2013pool benefit", "a indoor pool benefits", "the indoor pool benefits", "free indoor pool benefits program", "includes indoor pool benefit program", "free indoor pool benefit program", "indoor pool benefit available", "indoor pool benefits available", "employee indoor pool benefits program", "our indoor pool benefit", "with indoor pool benefit", "indoor pool\u2013benefit", "indoor pool benefit for employees", "indoor pool benefits for employees", "indoor pool benefit for all employees", "indoor pool benefits for all employees", "indoor pool benefit for staff", "indoor pool benefits for staff", "indoor pool benefit for all staff"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["indoor pool benefits for all staff", "indoor\u2014pool benefit", "indoor pool\u2014benefit", "indoor\u2014pool benefits", "indoor pool\u2014benefits", "indoor\u2013pool benefits", "indoor pool\u2013benefits", "indoor pool-benefits", "indoor-pool-benefits", "indoor pool-benefits program", "indoor-pool benefits program", "indoor-pool benefit program", "indoor-pool benefit plan", "indoor-pool benefits plan", "indoor pool benefit programs", "indoor pool benefits programs", "indoor pool benefits-program", "indoor\u2013pool benefit program", "indoor\u2014pool benefit program", "a indoor pool benefit program", "the indoor pool benefit program", "a indoor pool benefits program", "indoor\u2013pool\u2013benefit", "indoor\u2013pool\u2013benefits", "indoor\u2014pool\u2014benefit", "indoor pool benefit for team", "indoor pool benefits for team", "indoor pool benefit for the team", "indoor pool benefits for the team", "including indoor pool benefit", "including indoor pool benefits", "includes a indoor pool benefit", "includes the indoor pool benefit", "including a indoor pool benefit", "including the indoor pool benefit", "your indoor pool benefit", "indoor pool benefit packages", "indoor pool benefit plans", "indoor pool benefits packages", "indoor pool benefits plans", "indoor pool benefit for everyone", "indoor pool benefits for everyone", "indoor pool benefit for members", "indoor pool benefit for workers", "indoor\u2014pool\u2014benefits", "indoor pool benefit for team members", "indoor pool benefits for team members", "indoor pool benefit for the team members", "indoor pool benefit for all team members", "indoor pool benefit for colleagues", "indoor pool benefits for colleagues", "indoor pool benefit for teammates", "indoor pool benefits for teammates", "indoor pool benefits for workers", "indoor pool benefit for all workers", "indoor pool benefit for personnel", "indoor pool benefits for personnel"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("indoor pool benefit.").must).toEqual(onlySql);
  expect(post("indoor  pool benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fitness coaching").must).toEqual([...onlySql, { skill: "fitness_coaching", level: 2 }]);
  expect(post("wellness coaching").must).toEqual([...onlySql, { skill: "wellness_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
