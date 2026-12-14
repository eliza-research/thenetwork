import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["yoga pass benefit", "yoga pass benefit program", "yoga pass provided benefit", "yoga pass allowance benefit", "yoga pass stipend benefit", "yoga pass coverage benefit", "yoga pass perk benefit program", "yoga pass access benefit program", "yoga pass benefit provided", "employee yoga pass benefit", "yoga pass benefit program provided", "yoga pass benefits", "yoga pass benefit included", "yoga pass benefit package", "includes yoga pass benefit", "free yoga pass benefit", "yoga pass benefit-program", "yoga-pass benefit-program", "yoga pass benefit plan", "yoga pass benefit offered", "yoga pass benefits program", "yoga pass-benefit", "yoga-pass benefit", "yoga-pass-benefit", "yoga pass-benefit program", "yoga pass benefits package", "employee yoga pass benefits", "yoga pass benefits included", "yoga-pass benefits", "yoga pass benefits plan", "yoga pass benefits offered", "includes yoga pass benefits", "free yoga pass benefits", "a yoga pass benefit", "the yoga pass benefit", "(yoga pass benefit)", "yoga pass benefit?", "yoga pass benefit:", "yoga pass benefits program provided", "yoga\u2013pass benefit", "a yoga pass benefits", "the yoga pass benefits", "free yoga pass benefits program", "includes yoga pass benefit program", "free yoga pass benefit program", "yoga pass benefit available", "yoga pass benefits available", "employee yoga pass benefits program", "our yoga pass benefit", "with yoga pass benefit", "yoga pass\u2013benefit", "yoga pass benefit for employees", "yoga pass benefit for team members", "yoga pass benefits for team members", "yoga pass benefit for the team members", "yoga pass benefits for the team members", "yoga pass benefit for all team members", "yoga pass benefit for colleagues", "yoga pass benefits for colleagues", "yoga pass benefit for teammates", "yoga pass benefits for teammates", "yoga pass benefits for workers", "yoga pass benefit for all workers", "yoga pass benefit for personnel", "yoga pass benefits for personnel"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["yoga pass benefits for employees", "yoga pass benefit for all employees", "yoga pass benefits for all employees", "yoga pass benefit for staff", "yoga pass benefits for staff", "yoga pass benefit for all staff", "yoga pass benefits for all staff", "yoga\u2014pass benefit", "yoga pass\u2014benefit", "yoga\u2014pass benefits", "yoga pass\u2014benefits", "yoga\u2013pass benefits", "yoga pass\u2013benefits", "yoga pass-benefits", "yoga-pass-benefits", "yoga pass-benefits program", "yoga-pass benefits program", "yoga-pass benefit program", "yoga-pass benefit plan", "yoga-pass benefits plan", "yoga pass benefit programs", "yoga pass benefits programs", "yoga pass benefits-program", "yoga\u2013pass benefit program", "yoga\u2014pass benefit program", "a yoga pass benefit program", "the yoga pass benefit program", "a yoga pass benefits program", "yoga\u2013pass\u2013benefit", "yoga\u2013pass\u2013benefits", "yoga\u2014pass\u2014benefit", "yoga pass benefit for team", "yoga pass benefits for team", "yoga pass benefit for the team", "yoga pass benefits for the team", "including yoga pass benefit", "including yoga pass benefits", "includes a yoga pass benefit", "includes the yoga pass benefit", "including a yoga pass benefit", "including the yoga pass benefit", "your yoga pass benefit", "yoga pass benefit packages", "yoga pass benefit plans", "yoga pass benefits packages", "yoga pass benefits plans", "yoga pass benefit for everyone", "yoga pass benefits for everyone", "yoga pass benefit for members", "yoga pass benefit for workers", "yoga\u2014pass\u2014benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("yoga pass benefit.").must).toEqual(onlySql);
  expect(post("yoga  pass benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fitness coaching").must).toEqual([...onlySql, { skill: "fitness_coaching", level: 2 }]);
  expect(post("wellness coaching").must).toEqual([...onlySql, { skill: "wellness_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
