import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["outdoor pool benefit", "outdoor pool benefit program", "outdoor pool provided benefit", "outdoor pool allowance benefit", "outdoor pool stipend benefit", "outdoor pool coverage benefit", "outdoor pool perk benefit program", "outdoor pool access benefit program", "outdoor pool benefit provided", "employee outdoor pool benefit", "outdoor pool benefit program provided", "outdoor pool benefits", "outdoor pool benefit included", "outdoor pool benefit package", "includes outdoor pool benefit", "free outdoor pool benefit", "outdoor pool benefit-program", "outdoor-pool benefit-program", "outdoor pool benefit plan", "outdoor pool benefit offered", "outdoor pool benefits program", "outdoor pool-benefit", "outdoor-pool benefit", "outdoor-pool-benefit", "outdoor pool-benefit program", "outdoor pool benefits package", "employee outdoor pool benefits", "outdoor pool benefits included", "outdoor-pool benefits", "outdoor pool benefits plan", "outdoor pool benefits offered", "includes outdoor pool benefits", "free outdoor pool benefits", "a outdoor pool benefit", "the outdoor pool benefit", "(outdoor pool benefit)", "outdoor pool benefit?", "outdoor pool benefit:", "outdoor pool benefits program provided", "outdoor\u2013pool benefit", "a outdoor pool benefits", "the outdoor pool benefits", "free outdoor pool benefits program", "includes outdoor pool benefit program", "free outdoor pool benefit program", "outdoor pool benefit available", "outdoor pool benefits available", "employee outdoor pool benefits program", "our outdoor pool benefit", "with outdoor pool benefit", "outdoor pool\u2013benefit", "outdoor pool benefit for employees", "outdoor pool benefits for employees", "outdoor pool benefit for all employees", "outdoor pool benefits for all employees", "outdoor pool benefit for staff", "outdoor pool benefits for staff"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["outdoor pool benefit for all staff", "outdoor pool benefits for all staff", "outdoor\u2014pool benefit", "outdoor pool\u2014benefit", "outdoor\u2014pool benefits", "outdoor pool\u2014benefits", "outdoor\u2013pool benefits", "outdoor pool\u2013benefits", "outdoor pool-benefits", "outdoor-pool-benefits", "outdoor pool-benefits program", "outdoor-pool benefits program", "outdoor-pool benefit program", "outdoor-pool benefit plan", "outdoor-pool benefits plan", "outdoor pool benefit programs", "outdoor pool benefits programs", "outdoor pool benefits-program", "outdoor\u2013pool benefit program", "outdoor\u2014pool benefit program", "a outdoor pool benefit program", "the outdoor pool benefit program", "a outdoor pool benefits program", "outdoor\u2013pool\u2013benefit", "outdoor\u2013pool\u2013benefits", "outdoor\u2014pool\u2014benefit", "outdoor pool benefit for team", "outdoor pool benefits for team", "outdoor pool benefit for the team", "outdoor pool benefits for the team", "including outdoor pool benefit", "including outdoor pool benefits", "includes a outdoor pool benefit", "includes the outdoor pool benefit", "including a outdoor pool benefit", "including the outdoor pool benefit", "your outdoor pool benefit", "outdoor pool benefit packages", "outdoor pool benefit plans", "outdoor pool benefits packages", "outdoor pool benefits plans", "outdoor pool benefit for everyone", "outdoor pool benefits for everyone", "outdoor pool benefit for members", "outdoor pool benefit for workers", "outdoor\u2014pool\u2014benefits", "outdoor pool benefit for team members", "outdoor pool benefits for team members", "outdoor pool benefit for colleagues", "outdoor pool benefits for colleagues", "outdoor pool benefit for teammates", "outdoor pool benefits for teammates", "outdoor pool benefits for workers", "outdoor pool benefit for all workers", "outdoor pool benefit for personnel", "outdoor pool benefits for personnel"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("outdoor pool benefit.").must).toEqual(onlySql);
  expect(post("outdoor  pool benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fitness coaching").must).toEqual([...onlySql, { skill: "fitness_coaching", level: 2 }]);
  expect(post("wellness coaching").must).toEqual([...onlySql, { skill: "wellness_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
