import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["eldercare credit benefit", "eldercare credit benefit program", "eldercare credit provided benefit", "eldercare credit allowance benefit", "eldercare credit stipend benefit", "eldercare credit coverage benefit", "eldercare credit perk benefit program", "eldercare credit access benefit program", "eldercare credit benefit provided", "employee eldercare credit benefit", "eldercare credit benefits", "eldercare credit benefit included", "eldercare credit benefit package", "includes eldercare credit benefit", "free eldercare credit benefit", "eldercare credit benefit-program", "eldercare-credit benefit-program", "eldercare credit benefit plan", "eldercare credit benefit offered", "eldercare credit benefits program", "eldercare credit-benefit", "eldercare-credit benefit", "eldercare-credit-benefit", "eldercare credit-benefit program", "eldercare credit benefits package", "employee eldercare credit benefits", "eldercare credit benefits included", "eldercare-credit benefits", "eldercare credit benefits plan", "eldercare credit benefits offered", "includes eldercare credit benefits", "free eldercare credit benefits", "a eldercare credit benefit", "the eldercare credit benefit", "(eldercare credit benefit)", "eldercare credit benefit?", "eldercare credit benefit:", "eldercare\u2013credit benefit", "a eldercare credit benefits", "the eldercare credit benefits", "free eldercare credit benefits program", "free eldercare credit benefit program", "eldercare credit benefit available", "eldercare credit benefits available", "our eldercare credit benefit", "with eldercare credit benefit", "eldercare credit\u2013benefit", "eldercare credit benefit for employees", "eldercare credit benefits for employees", "eldercare credit benefit for staff"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["eldercare credit benefits for staff", "eldercare credit benefit for all staff", "eldercare credit benefits for all staff", "eldercare\u2014credit benefit", "eldercare credit\u2014benefit", "eldercare\u2014credit benefits", "eldercare credit\u2014benefits", "eldercare\u2013credit benefits", "eldercare credit\u2013benefits", "eldercare credit-benefits", "eldercare-credit-benefits", "eldercare credit-benefits program", "eldercare-credit benefits program", "eldercare credit benefit for all employees", "eldercare credit benefits for all employees", "eldercare-credit benefit program", "eldercare-credit benefit plan", "eldercare-credit benefits plan", "eldercare credit benefit programs", "eldercare credit benefits programs", "eldercare credit benefits-program", "eldercare\u2013credit benefit program", "eldercare\u2014credit benefit program", "a eldercare credit benefit program", "the eldercare credit benefit program", "a eldercare credit benefits program", "eldercare\u2013credit\u2013benefit", "eldercare\u2013credit\u2013benefits", "eldercare\u2014credit\u2014benefit", "eldercare credit benefit for team", "eldercare credit benefits for team", "eldercare credit benefit for the team", "eldercare credit benefits for the team", "including eldercare credit benefit", "including eldercare credit benefits", "includes a eldercare credit benefit", "includes the eldercare credit benefit", "including a eldercare credit benefit", "including the eldercare credit benefit", "your eldercare credit benefit", "eldercare credit benefit packages", "eldercare credit benefit plans", "eldercare credit benefits packages", "eldercare credit benefits plans", "eldercare credit benefit for everyone", "eldercare credit benefits for everyone", "eldercare credit benefit for members", "eldercare credit benefit for workers", "eldercare\u2014credit\u2014benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("eldercare credit benefit.").must).toEqual(onlySql);
  expect(post("eldercare  credit benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("patient services").must).toEqual([...onlySql, { skill: "patient_services", level: 2 }]);
  expect(post("health coaching").must).toEqual([...onlySql, { skill: "health_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
