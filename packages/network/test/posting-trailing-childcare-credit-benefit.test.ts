import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["childcare credit benefit", "childcare credit benefit program", "childcare credit provided benefit", "childcare credit allowance benefit", "childcare credit stipend benefit", "childcare credit coverage benefit", "childcare credit perk benefit program", "childcare credit access benefit program", "childcare credit benefit provided", "employee childcare credit benefit", "childcare credit benefits", "childcare credit benefit included", "childcare credit benefit package", "includes childcare credit benefit", "free childcare credit benefit", "childcare credit benefit-program", "childcare-credit benefit-program", "childcare credit benefit plan", "childcare credit benefit offered", "childcare credit benefits program", "childcare credit-benefit", "childcare-credit benefit", "childcare-credit-benefit", "childcare credit-benefit program", "childcare credit benefits package", "employee childcare credit benefits", "childcare credit benefits included", "childcare-credit benefits", "childcare credit benefits plan", "childcare credit benefits offered", "includes childcare credit benefits", "free childcare credit benefits", "a childcare credit benefit", "the childcare credit benefit", "(childcare credit benefit)", "childcare credit benefit?", "childcare credit benefit:", "childcare\u2013credit benefit", "a childcare credit benefits", "the childcare credit benefits", "free childcare credit benefits program", "free childcare credit benefit program", "childcare credit benefit available", "childcare credit benefits available", "our childcare credit benefit", "with childcare credit benefit", "childcare credit\u2013benefit", "childcare credit benefit for employees", "childcare credit benefits for employees", "childcare credit benefit for staff"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["childcare credit benefits for staff", "childcare credit benefit for all staff", "childcare credit benefits for all staff", "childcare\u2014credit benefit", "childcare credit\u2014benefit", "childcare\u2014credit benefits", "childcare credit\u2014benefits", "childcare\u2013credit benefits", "childcare credit\u2013benefits", "childcare credit-benefits", "childcare-credit-benefits", "childcare credit-benefits program", "childcare-credit benefits program", "childcare credit benefit for all employees", "childcare credit benefits for all employees", "childcare-credit benefit program", "childcare-credit benefit plan", "childcare-credit benefits plan", "childcare credit benefit programs", "childcare credit benefits programs", "childcare credit benefits-program", "childcare\u2013credit benefit program", "childcare\u2014credit benefit program", "a childcare credit benefit program", "the childcare credit benefit program", "a childcare credit benefits program", "childcare\u2013credit\u2013benefit", "childcare\u2013credit\u2013benefits", "childcare\u2014credit\u2014benefit", "childcare credit benefit for team", "childcare credit benefits for team", "childcare credit benefit for the team", "childcare credit benefits for the team", "including childcare credit benefit", "including childcare credit benefits", "includes a childcare credit benefit", "includes the childcare credit benefit", "including a childcare credit benefit", "including the childcare credit benefit", "your childcare credit benefit", "childcare credit benefit packages", "childcare credit benefit plans", "childcare credit benefits packages", "childcare credit benefits plans", "childcare credit benefit for everyone", "childcare credit benefits for everyone", "childcare credit benefit for members", "childcare credit benefit for workers", "childcare\u2014credit\u2014benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("childcare credit benefit.").must).toEqual(onlySql);
  expect(post("childcare  credit benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("child development").must).toEqual([...onlySql, { skill: "child_development", level: 2 }]);
  expect(post("scheduling coordination").must).toEqual([...onlySql, { skill: "scheduling_coordination", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
