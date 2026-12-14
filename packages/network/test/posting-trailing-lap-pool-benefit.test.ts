import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["lap pool benefit", "lap pool benefit program", "lap pool provided benefit", "lap pool allowance benefit", "lap pool stipend benefit", "lap pool coverage benefit", "lap pool perk benefit program", "lap pool access benefit program", "lap pool benefit provided", "employee lap pool benefit", "lap pool benefit program provided", "lap pool benefits", "lap pool benefit included", "lap pool benefit package", "includes lap pool benefit", "free lap pool benefit", "lap pool benefit-program", "lap-pool benefit-program", "lap pool benefit plan", "lap pool benefit offered", "lap pool benefits program", "lap pool-benefit", "lap-pool benefit", "lap-pool-benefit", "lap pool-benefit program", "lap pool benefits package", "employee lap pool benefits", "lap pool benefits included", "lap-pool benefits", "lap pool benefits plan", "lap pool benefits offered", "includes lap pool benefits", "free lap pool benefits", "a lap pool benefit", "the lap pool benefit", "(lap pool benefit)", "lap pool benefit?", "lap pool benefit:", "lap pool benefits program provided", "lap\u2013pool benefit", "a lap pool benefits", "the lap pool benefits", "free lap pool benefits program", "includes lap pool benefit program", "free lap pool benefit program", "lap pool benefit available", "lap pool benefits available", "employee lap pool benefits program", "our lap pool benefit", "with lap pool benefit", "lap pool\u2013benefit", "lap pool benefit for employees", "lap pool benefits for employees", "lap pool benefit for all employees", "lap pool benefits for all employees", "lap pool benefit for staff", "lap pool benefits for staff", "lap pool benefit for all staff"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["lap pool benefits for all staff", "lap\u2014pool benefit", "lap pool\u2014benefit", "lap\u2014pool benefits", "lap pool\u2014benefits", "lap\u2013pool benefits", "lap pool\u2013benefits", "lap pool-benefits", "lap-pool-benefits", "lap pool-benefits program", "lap-pool benefits program", "lap-pool benefit program", "lap-pool benefit plan", "lap-pool benefits plan", "lap pool benefit programs", "lap pool benefits programs", "lap pool benefits-program", "lap\u2013pool benefit program", "lap\u2014pool benefit program", "a lap pool benefit program", "the lap pool benefit program", "a lap pool benefits program", "lap\u2013pool\u2013benefit", "lap\u2013pool\u2013benefits", "lap\u2014pool\u2014benefit", "lap pool benefit for team", "lap pool benefits for team", "lap pool benefit for the team", "lap pool benefits for the team", "including lap pool benefit", "including lap pool benefits", "includes a lap pool benefit", "includes the lap pool benefit", "including a lap pool benefit", "including the lap pool benefit", "your lap pool benefit", "lap pool benefit packages", "lap pool benefit plans", "lap pool benefits packages", "lap pool benefits plans", "lap pool benefit for everyone", "lap pool benefits for everyone", "lap pool benefit for members", "lap pool benefit for workers", "lap\u2014pool\u2014benefits", "lap pool benefit for team members", "lap pool benefits for team members", "lap pool benefit for the team members", "lap pool benefits for the team members", "lap pool benefit for all team members", "lap pool benefit for colleagues", "lap pool benefits for colleagues", "lap pool benefit for teammates", "lap pool benefits for teammates", "lap pool benefits for workers", "lap pool benefit for all workers", "lap pool benefit for personnel", "lap pool benefits for personnel"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("lap pool benefit.").must).toEqual(onlySql);
  expect(post("lap  pool benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fitness coaching").must).toEqual([...onlySql, { skill: "fitness_coaching", level: 2 }]);
  expect(post("wellness coaching").must).toEqual([...onlySql, { skill: "wellness_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
