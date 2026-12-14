import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["golf cart benefit", "golf cart benefit program", "golf cart provided benefit", "golf cart allowance benefit", "golf cart stipend benefit", "golf cart coverage benefit", "golf cart perk benefit program", "golf cart access benefit program", "golf cart benefit provided", "employee golf cart benefit", "golf cart benefit program provided", "golf cart benefits", "golf cart benefit included", "golf cart benefit package", "includes golf cart benefit", "free golf cart benefit", "golf cart benefit-program", "golf-cart benefit-program", "golf cart benefit plan", "golf cart benefit offered", "golf cart benefits program", "golf cart-benefit", "golf-cart benefit", "golf-cart-benefit", "golf cart-benefit program", "golf cart benefits package", "employee golf cart benefits", "golf cart benefits included", "golf-cart benefits", "golf cart benefits plan", "golf cart benefits offered", "includes golf cart benefits", "free golf cart benefits", "a golf cart benefit", "the golf cart benefit", "(golf cart benefit)", "golf cart benefit?", "golf cart benefit:", "golf cart benefits program provided", "golf\u2013cart benefit", "a golf cart benefits", "the golf cart benefits", "free golf cart benefits program", "includes golf cart benefit program", "free golf cart benefit program", "golf cart benefit available", "golf cart benefits available", "employee golf cart benefits program", "our golf cart benefit", "with golf cart benefit", "golf cart\u2013benefit", "golf cart benefit for employees", "golf cart benefits for employees", "golf cart benefit for all employees", "golf cart benefits for all employees", "golf cart benefit for staff", "golf cart benefits for staff", "golf cart benefit for all staff"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["golf cart benefits for all staff", "golf\u2014cart benefit", "golf cart\u2014benefit", "golf\u2014cart benefits", "golf cart\u2014benefits", "golf\u2013cart benefits", "golf cart\u2013benefits", "golf cart-benefits", "golf-cart-benefits", "golf cart-benefits program", "golf-cart benefits program", "golf-cart benefit program", "golf-cart benefit plan", "golf-cart benefits plan", "golf cart benefit programs", "golf cart benefits programs", "golf cart benefits-program", "golf\u2013cart benefit program", "golf\u2014cart benefit program", "a golf cart benefit program", "the golf cart benefit program", "a golf cart benefits program", "golf\u2013cart\u2013benefit", "golf\u2013cart\u2013benefits", "golf\u2014cart\u2014benefit", "golf cart benefit for team", "golf cart benefits for team", "golf cart benefit for the team", "golf cart benefits for the team", "including golf cart benefit", "including golf cart benefits", "includes a golf cart benefit", "includes the golf cart benefit", "including a golf cart benefit", "including the golf cart benefit", "your golf cart benefit", "golf cart benefit packages", "golf cart benefit plans", "golf cart benefits packages", "golf cart benefits plans", "golf cart benefit for everyone", "golf cart benefits for everyone", "golf cart benefit for members", "golf cart benefit for workers", "golf\u2014cart\u2014benefits", "golf cart benefit for team members", "golf cart benefits for team members", "golf cart benefit for the team members", "golf cart benefits for the team members", "golf cart benefit for all team members", "golf cart benefit for colleagues", "golf cart benefits for colleagues", "golf cart benefit for teammates", "golf cart benefits for teammates", "golf cart benefits for workers", "golf cart benefit for all workers", "golf cart benefit for personnel", "golf cart benefits for personnel"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("golf cart benefit.").must).toEqual(onlySql);
  expect(post("golf  cart benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fitness coaching").must).toEqual([...onlySql, { skill: "fitness_coaching", level: 2 }]);
  expect(post("wellness coaching").must).toEqual([...onlySql, { skill: "wellness_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
