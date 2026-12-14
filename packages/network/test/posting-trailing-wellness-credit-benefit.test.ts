import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["wellness credit benefit", "wellness credit benefit program", "wellness credit provided benefit", "wellness credit allowance benefit", "wellness credit stipend benefit", "wellness credit coverage benefit", "wellness credit perk benefit program", "wellness credit access benefit program", "wellness credit benefit provided", "employee wellness credit benefit", "wellness credit benefit program provided", "wellness credit benefits", "wellness credit benefit included", "wellness credit benefit package", "includes wellness credit benefit", "free wellness credit benefit", "wellness credit benefit-program", "wellness-credit benefit-program", "wellness credit benefit plan", "wellness credit benefit offered", "wellness credit benefits program", "wellness credit-benefit", "wellness-credit benefit", "wellness-credit-benefit", "wellness credit-benefit program", "wellness credit benefits package", "employee wellness credit benefits", "wellness credit benefits included", "wellness-credit benefits", "wellness credit benefits plan", "wellness credit benefits offered", "includes wellness credit benefits", "free wellness credit benefits", "a wellness credit benefit", "the wellness credit benefit", "(wellness credit benefit)", "wellness credit benefit?", "wellness credit benefit:", "wellness\u2013credit benefit", "a wellness credit benefits", "the wellness credit benefits", "free wellness credit benefits program", "includes wellness credit benefit program", "free wellness credit benefit program", "wellness credit benefit available", "wellness credit benefits available", "our wellness credit benefit", "with wellness credit benefit", "wellness credit\u2013benefit", "wellness credit benefit for employees", "wellness credit benefits for employees", "wellness credit benefit for team members", "wellness credit benefit for colleagues", "wellness credit benefits for colleagues", "wellness credit benefit for teammates", "wellness credit benefits for teammates", "wellness credit benefits for workers", "wellness credit benefit for all workers", "wellness credit benefit for personnel", "wellness credit benefits for personnel"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["wellness credit benefit for staff", "wellness credit benefits for staff", "wellness credit benefit for all staff", "wellness credit benefits for all staff", "wellness\u2014credit benefit", "wellness credit\u2014benefit", "wellness\u2014credit benefits", "wellness credit\u2014benefits", "wellness\u2013credit benefits", "wellness credit\u2013benefits", "wellness credit-benefits", "wellness-credit-benefits", "wellness credit-benefits program", "wellness-credit benefits program", "wellness credit benefit for all employees", "wellness credit benefits for all employees", "wellness-credit benefit program", "wellness-credit benefit plan", "wellness-credit benefits plan", "wellness credit benefit programs", "wellness credit benefits programs", "wellness credit benefits-program", "wellness\u2013credit benefit program", "wellness\u2014credit benefit program", "a wellness credit benefit program", "the wellness credit benefit program", "a wellness credit benefits program", "wellness\u2013credit\u2013benefit", "wellness\u2013credit\u2013benefits", "wellness\u2014credit\u2014benefit", "wellness credit benefit for team", "wellness credit benefits for team", "wellness credit benefit for the team", "wellness credit benefits for the team", "including wellness credit benefit", "including wellness credit benefits", "includes a wellness credit benefit", "includes the wellness credit benefit", "including a wellness credit benefit", "including the wellness credit benefit", "your wellness credit benefit", "wellness credit benefit packages", "wellness credit benefit plans", "wellness credit benefits packages", "wellness credit benefits plans", "wellness credit benefit for everyone", "wellness credit benefits for everyone", "wellness credit benefit for members", "wellness credit benefit for workers", "wellness\u2014credit\u2014benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("wellness credit benefit.").must).toEqual(onlySql);
  expect(post("wellness  credit benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fitness coaching").must).toEqual([...onlySql, { skill: "fitness_coaching", level: 2 }]);
  expect(post("wellness coaching").must).toEqual([...onlySql, { skill: "wellness_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
