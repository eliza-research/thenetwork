import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["breakfast credit benefit", "breakfast credit benefit program", "breakfast credit provided benefit", "breakfast credit allowance benefit", "breakfast credit stipend benefit", "breakfast credit coverage benefit", "breakfast credit perk benefit program", "breakfast credit access benefit program", "breakfast credit benefit provided", "employee breakfast credit benefit", "breakfast credit benefits", "breakfast credit benefit included", "breakfast credit benefit package", "includes breakfast credit benefit", "free breakfast credit benefit", "breakfast credit benefit-program", "breakfast-credit benefit-program", "breakfast credit benefit plan", "breakfast credit benefit offered", "breakfast credit benefits program", "breakfast credit-benefit", "breakfast-credit benefit", "breakfast-credit-benefit", "breakfast credit-benefit program", "breakfast credit benefits package", "employee breakfast credit benefits", "breakfast credit benefits included", "breakfast-credit benefits", "breakfast credit benefits plan", "breakfast credit benefits offered", "includes breakfast credit benefits", "free breakfast credit benefits", "a breakfast credit benefit", "the breakfast credit benefit", "(breakfast credit benefit)", "breakfast credit benefit?", "breakfast credit benefit:", "breakfast\u2013credit benefit", "a breakfast credit benefits", "the breakfast credit benefits", "free breakfast credit benefits program", "free breakfast credit benefit program", "breakfast credit benefit available", "breakfast credit benefits available", "our breakfast credit benefit", "with breakfast credit benefit", "breakfast credit\u2013benefit", "breakfast credit benefit for employees", "breakfast credit benefits for employees", "breakfast credit benefit for staff", "breakfast credit benefits for staff", "breakfast credit benefit for all staff", "breakfast credit benefits for all staff", "breakfast\u2014credit benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["breakfast credit\u2014benefit", "breakfast\u2014credit benefits", "breakfast credit\u2014benefits", "breakfast\u2013credit benefits", "breakfast credit\u2013benefits", "breakfast credit-benefits", "breakfast-credit-benefits", "breakfast credit-benefits program", "breakfast-credit benefits program", "breakfast credit benefit for all employees", "breakfast credit benefits for all employees", "breakfast-credit benefit program", "breakfast-credit benefit plan", "breakfast-credit benefits plan", "breakfast credit benefit programs", "breakfast credit benefits programs", "breakfast credit benefits-program", "breakfast\u2013credit benefit program", "breakfast\u2014credit benefit program", "a breakfast credit benefit program", "the breakfast credit benefit program", "a breakfast credit benefits program", "breakfast\u2013credit\u2013benefit", "breakfast\u2013credit\u2013benefits", "breakfast\u2014credit\u2014benefit", "breakfast credit benefit for team", "breakfast credit benefits for team", "breakfast credit benefit for the team", "breakfast credit benefits for the team", "including breakfast credit benefit", "including breakfast credit benefits", "includes a breakfast credit benefit", "includes the breakfast credit benefit", "including a breakfast credit benefit", "including the breakfast credit benefit", "your breakfast credit benefit", "breakfast credit benefit packages", "breakfast credit benefit plans", "breakfast credit benefits packages", "breakfast credit benefits plans", "breakfast credit benefit for everyone", "breakfast credit benefits for everyone", "breakfast credit benefit for members", "breakfast credit benefit for workers", "breakfast\u2014credit\u2014benefits", "breakfast credit benefit for colleagues", "breakfast credit benefits for colleagues", "breakfast credit benefit for teammates", "breakfast credit benefits for teammates", "breakfast credit benefits for workers", "breakfast credit benefit for all workers", "breakfast credit benefit for personnel", "breakfast credit benefits for personnel"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("breakfast credit benefit.").must).toEqual(onlySql);
  expect(post("breakfast  credit benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("catering operations").must).toEqual([...onlySql, { skill: "catering_operations", level: 2 }]);
  expect(post("food service").must).toEqual([...onlySql, { skill: "food_service", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
