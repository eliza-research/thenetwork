import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["coaching credit benefit", "coaching credit benefit program", "coaching credit provided benefit", "coaching credit allowance benefit", "coaching credit stipend benefit", "coaching credit coverage benefit", "coaching credit perk benefit program", "coaching credit access benefit program", "coaching credit benefit provided", "employee coaching credit benefit", "coaching credit benefit program provided", "coaching credit benefits", "coaching credit benefit included", "coaching credit benefit package", "includes coaching credit benefit", "free coaching credit benefit", "coaching credit benefit-program", "coaching-credit benefit-program", "coaching credit benefit plan", "coaching credit benefit offered", "coaching credit benefits program", "coaching credit-benefit", "coaching-credit benefit", "coaching-credit-benefit", "coaching credit-benefit program", "coaching credit benefits package", "employee coaching credit benefits", "coaching credit benefits included", "coaching-credit benefits", "coaching credit benefits plan", "coaching credit benefits offered", "includes coaching credit benefits", "free coaching credit benefits", "a coaching credit benefit", "the coaching credit benefit", "(coaching credit benefit)", "coaching credit benefit?", "coaching credit benefit:", "coaching\u2013credit benefit", "a coaching credit benefits", "the coaching credit benefits", "free coaching credit benefits program", "includes coaching credit benefit program", "free coaching credit benefit program", "coaching credit benefit available", "coaching credit benefits available", "our coaching credit benefit", "with coaching credit benefit", "coaching credit\u2013benefit", "coaching credit benefit for employees", "coaching credit benefits for employees", "coaching credit benefit for team members", "coaching credit benefit for colleagues", "coaching credit benefits for colleagues", "coaching credit benefit for teammates", "coaching credit benefits for teammates", "coaching credit benefits for workers", "coaching credit benefit for all workers", "coaching credit benefit for personnel", "coaching credit benefits for personnel", "coaching credit benefits for all workers", "coaching credit benefits for all members", "coaching credit benefit for all members"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["coaching credit benefit for staff", "coaching credit benefits for staff", "coaching credit benefit for all staff", "coaching credit benefits for all staff", "coaching\u2014credit benefit", "coaching credit\u2014benefit", "coaching\u2014credit benefits", "coaching credit\u2014benefits", "coaching\u2013credit benefits", "coaching credit\u2013benefits", "coaching credit-benefits", "coaching-credit-benefits", "coaching credit-benefits program", "coaching-credit benefits program", "coaching credit benefit for all employees", "coaching credit benefits for all employees", "coaching-credit benefit program", "coaching-credit benefit plan", "coaching-credit benefits plan", "coaching credit benefit programs", "coaching credit benefits programs", "coaching credit benefits-program", "coaching\u2013credit benefit program", "coaching\u2014credit benefit program", "a coaching credit benefit program", "the coaching credit benefit program", "a coaching credit benefits program", "coaching\u2013credit\u2013benefit", "coaching\u2013credit\u2013benefits", "coaching\u2014credit\u2014benefit", "coaching credit benefit for team", "coaching credit benefits for team", "coaching credit benefit for the team", "coaching credit benefits for the team", "including coaching credit benefit", "including coaching credit benefits", "includes a coaching credit benefit", "includes the coaching credit benefit", "including a coaching credit benefit", "including the coaching credit benefit", "your coaching credit benefit", "coaching credit benefit packages", "coaching credit benefit plans", "coaching credit benefits packages", "coaching credit benefits plans", "coaching credit benefit for everyone", "coaching credit benefits for everyone", "coaching credit benefit for members", "coaching credit benefit for workers", "coaching\u2014credit\u2014benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("coaching credit benefit.").must).toEqual(onlySql);
  expect(post("coaching  credit benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fitness coaching").must).toEqual([...onlySql, { skill: "fitness_coaching", level: 2 }]);
  expect(post("wellness coaching").must).toEqual([...onlySql, { skill: "wellness_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
