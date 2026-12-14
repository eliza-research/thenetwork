import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["college counseling benefit", "college counseling benefit program", "college counseling provided benefit", "college counseling allowance benefit", "college counseling stipend benefit", "college counseling coverage benefit", "college counseling perk benefit program", "college counseling benefit provided", "employee college counseling benefit", "college counseling benefits", "college counseling benefit included", "college counseling benefit package", "includes college counseling benefit", "free college counseling benefit", "college counseling benefit-program", "college-counseling benefit-program", "college counseling benefit plan", "college counseling benefit offered", "college counseling benefits program", "college counseling-benefit", "college-counseling benefit", "college-counseling-benefit", "college counseling-benefit program", "college counseling benefits package", "employee college counseling benefits", "college counseling benefits included", "college-counseling benefits", "college counseling benefits plan", "college counseling benefits offered"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["includes college counseling benefits", "free college counseling benefits", "a college counseling benefit", "the college counseling benefit", "(college counseling benefit)", "college counseling benefit?", "college counseling benefit:", "college\u2013counseling benefit", "a college counseling benefits", "the college counseling benefits", "free college counseling benefits program", "free college counseling benefit program", "college counseling benefit available", "college counseling benefits available", "our college counseling benefit", "with college counseling benefit", "college counseling\u2013benefit", "college counseling benefit for employees", "college counseling benefit for staff", "college counseling benefits for staff", "college counseling benefit for all staff", "college\u2014counseling benefit", "college counseling\u2014benefit", "college\u2014counseling benefits", "college counseling\u2014benefits", "college\u2013counseling benefits", "college counseling\u2013benefits", "college counseling-benefits", "college-counseling-benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("college counseling benefit.").must).toEqual(onlySql);
  expect(post("college  counseling benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("child development").must).toEqual([...onlySql, { skill: "child_development", level: 2 }]);
  expect(post("scheduling coordination").must).toEqual([...onlySql, { skill: "scheduling_coordination", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
