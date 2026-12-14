import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["ice bath benefit", "ice bath benefit program", "ice bath provided benefit", "ice bath allowance benefit", "ice bath stipend benefit", "ice bath coverage benefit", "ice bath perk benefit program", "ice bath access benefit program", "ice bath benefit provided", "employee ice bath benefit", "ice bath benefit program provided", "ice bath benefits", "ice bath benefit included", "ice bath benefit package", "includes ice bath benefit", "free ice bath benefit", "ice bath benefit-program", "ice-bath benefit-program", "ice bath benefit plan", "ice bath benefit offered", "ice bath benefits program", "ice bath-benefit", "ice-bath benefit", "ice-bath-benefit", "ice bath-benefit program", "ice bath benefits package", "employee ice bath benefits", "ice bath benefits included", "ice-bath benefits", "ice bath benefits plan", "ice bath benefits offered", "includes ice bath benefits", "free ice bath benefits", "a ice bath benefit", "the ice bath benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["(ice bath benefit)", "ice bath benefit?", "ice bath benefit:", "ice bath benefits program provided", "ice\u2013bath benefit", "a ice bath benefits", "the ice bath benefits", "free ice bath benefits program", "includes ice bath benefit program", "free ice bath benefit program", "ice bath benefit available", "ice bath benefits available", "employee ice bath benefits program", "our ice bath benefit", "with ice bath benefit", "ice bath\u2013benefit", "ice bath benefit for employees", "ice bath benefits for employees", "ice bath benefit for all employees", "ice bath benefits for all employees", "ice bath benefit for staff", "ice bath benefits for staff", "ice bath benefit for all staff", "ice bath benefits for all staff", "ice\u2014bath benefit", "ice bath\u2014benefit", "ice\u2014bath benefits", "ice bath\u2014benefits", "ice\u2013bath benefits", "ice bath\u2013benefits", "ice bath-benefits", "ice-bath-benefits", "ice bath-benefits program", "ice-bath benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("ice bath benefit.").must).toEqual(onlySql);
  expect(post("ice  bath benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fitness coaching").must).toEqual([...onlySql, { skill: "fitness_coaching", level: 2 }]);
  expect(post("wellness coaching").must).toEqual([...onlySql, { skill: "wellness_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
