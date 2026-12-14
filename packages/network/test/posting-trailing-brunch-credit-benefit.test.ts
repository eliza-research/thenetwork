import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["brunch credit benefit", "brunch credit benefit program", "brunch credit provided benefit", "brunch credit allowance benefit", "brunch credit stipend benefit", "brunch credit coverage benefit", "brunch credit perk benefit program", "brunch credit access benefit program", "brunch credit benefit provided", "employee brunch credit benefit", "brunch credit benefit program provided", "brunch credit benefits", "brunch credit benefit included", "brunch credit benefit package", "includes brunch credit benefit", "free brunch credit benefit", "brunch credit benefit-program", "brunch-credit benefit-program", "brunch credit benefit plan", "brunch credit benefit offered", "brunch credit benefits program", "brunch credit-benefit", "brunch-credit benefit", "brunch-credit-benefit", "brunch credit-benefit program", "brunch credit benefits package", "employee brunch credit benefits", "brunch credit benefits included", "brunch-credit benefits", "brunch credit benefits plan", "brunch credit benefits offered", "includes brunch credit benefits", "free brunch credit benefits", "a brunch credit benefit", "the brunch credit benefit", "(brunch credit benefit)", "brunch credit benefit?", "brunch credit benefit:", "brunch credit benefits program provided", "brunch\u2013credit benefit", "a brunch credit benefits", "the brunch credit benefits", "free brunch credit benefits program", "includes brunch credit benefit program", "free brunch credit benefit program", "brunch credit benefit available", "brunch credit benefits available", "employee brunch credit benefits program", "our brunch credit benefit", "with brunch credit benefit", "brunch credit\u2013benefit", "brunch credit benefit for employees", "brunch credit benefits for employees", "brunch credit benefit for all employees", "brunch credit benefits for all employees", "brunch credit benefit for staff", "brunch credit benefits for staff"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["brunch credit benefit for all staff", "brunch credit benefits for all staff", "brunch\u2014credit benefit", "brunch credit\u2014benefit", "brunch\u2014credit benefits", "brunch credit\u2014benefits", "brunch\u2013credit benefits", "brunch credit\u2013benefits", "brunch credit-benefits", "brunch-credit-benefits", "brunch credit-benefits program", "brunch-credit benefits program", "brunch-credit benefit program", "brunch-credit benefit plan", "brunch-credit benefits plan", "brunch credit benefit programs", "brunch credit benefits programs", "brunch credit benefits-program", "brunch\u2013credit benefit program", "brunch\u2014credit benefit program", "a brunch credit benefit program", "the brunch credit benefit program", "a brunch credit benefits program", "brunch\u2013credit\u2013benefit", "brunch\u2013credit\u2013benefits", "brunch\u2014credit\u2014benefit", "brunch credit benefit for team", "brunch credit benefits for team", "brunch credit benefit for the team", "brunch credit benefits for the team", "including brunch credit benefit", "including brunch credit benefits", "includes a brunch credit benefit", "includes the brunch credit benefit", "including a brunch credit benefit", "including the brunch credit benefit", "your brunch credit benefit", "brunch credit benefit packages", "brunch credit benefit plans", "brunch credit benefits packages", "brunch credit benefits plans", "brunch credit benefit for everyone", "brunch credit benefits for everyone", "brunch credit benefit for members", "brunch credit benefit for workers", "brunch\u2014credit\u2014benefits", "brunch credit benefit for team members", "brunch credit benefits for team members", "brunch credit benefit for colleagues", "brunch credit benefits for colleagues", "brunch credit benefit for teammates", "brunch credit benefits for teammates", "brunch credit benefits for workers", "brunch credit benefit for all workers", "brunch credit benefit for personnel", "brunch credit benefits for personnel"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("brunch credit benefit.").must).toEqual(onlySql);
  expect(post("brunch  credit benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("catering operations").must).toEqual([...onlySql, { skill: "catering_operations", level: 2 }]);
  expect(post("food service").must).toEqual([...onlySql, { skill: "food_service", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
