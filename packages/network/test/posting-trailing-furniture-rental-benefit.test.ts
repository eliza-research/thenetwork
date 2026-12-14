import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["furniture rental benefit", "furniture rental benefit program", "furniture rental provided benefit", "furniture rental allowance benefit", "furniture rental stipend benefit", "furniture rental coverage benefit", "furniture rental perk benefit program", "furniture rental access benefit program", "furniture rental benefit provided", "employee furniture rental benefit", "furniture rental benefits", "furniture rental benefit included", "furniture rental benefit package", "includes furniture rental benefit", "free furniture rental benefit", "furniture rental benefit-program", "furniture-rental benefit-program", "furniture rental benefit plan", "furniture rental benefit offered", "furniture rental benefits program", "furniture rental-benefit", "furniture-rental benefit", "furniture-rental-benefit", "furniture rental-benefit program", "furniture rental benefits package", "employee furniture rental benefits", "furniture rental benefits included", "furniture-rental benefits", "furniture rental benefits plan", "furniture rental benefits offered", "includes furniture rental benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free furniture rental benefits", "a furniture rental benefit", "the furniture rental benefit", "(furniture rental benefit)", "furniture rental benefit?", "furniture rental benefit:", "furniture\u2013rental benefit", "a furniture rental benefits", "the furniture rental benefits", "free furniture rental benefits program", "free furniture rental benefit program", "furniture rental benefit available", "furniture rental benefits available", "our furniture rental benefit", "with furniture rental benefit", "furniture rental\u2013benefit", "furniture rental benefit for employees", "furniture rental benefits for employees", "furniture rental benefit for staff", "furniture rental benefits for staff", "furniture rental benefit for all staff", "furniture rental benefits for all staff", "furniture\u2014rental benefit", "furniture rental\u2014benefit", "furniture\u2014rental benefits", "furniture rental\u2014benefits", "furniture\u2013rental benefits", "furniture rental\u2013benefits", "furniture rental-benefits", "furniture-rental-benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("furniture rental benefit.").must).toEqual(onlySql);
  expect(post("furniture  rental benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
