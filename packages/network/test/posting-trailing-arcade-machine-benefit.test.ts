import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["arcade machine benefit", "arcade machine benefit program", "arcade machine provided benefit", "arcade machine allowance benefit", "arcade machine stipend benefit", "arcade machine coverage benefit", "arcade machine perk benefit program", "arcade machine access benefit program", "arcade machine benefit provided", "employee arcade machine benefit", "arcade machine benefit program provided", "arcade machine benefits", "arcade machine benefit included", "arcade machine benefit package", "includes arcade machine benefit", "free arcade machine benefit", "arcade machine benefit-program", "arcade-machine benefit-program", "arcade machine benefit plan", "arcade machine benefit offered", "arcade machine benefits program", "arcade machine-benefit", "arcade-machine benefit", "arcade-machine-benefit", "arcade machine-benefit program", "arcade machine benefits package", "employee arcade machine benefits", "arcade machine benefits included", "arcade-machine benefits", "arcade machine benefits plan", "arcade machine benefits offered", "includes arcade machine benefits", "free arcade machine benefits", "a arcade machine benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["the arcade machine benefit", "(arcade machine benefit)", "arcade machine benefit?", "arcade machine benefit:", "arcade machine benefits program provided", "arcade\u2013machine benefit", "a arcade machine benefits", "the arcade machine benefits", "free arcade machine benefits program", "includes arcade machine benefit program", "free arcade machine benefit program", "arcade machine benefit available", "arcade machine benefits available", "employee arcade machine benefits program", "our arcade machine benefit", "with arcade machine benefit", "arcade machine\u2013benefit", "arcade machine benefit for employees", "arcade machine benefits for employees", "arcade machine benefit for all employees", "arcade machine benefit for staff", "arcade machine benefits for staff", "arcade machine benefit for all staff", "arcade machine benefits for all staff", "arcade\u2014machine benefit", "arcade machine\u2014benefit", "arcade\u2014machine benefits", "arcade machine\u2014benefits", "arcade\u2013machine benefits", "arcade machine\u2013benefits", "arcade machine-benefits", "arcade-machine-benefits", "arcade machine-benefits program", "arcade-machine benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("arcade machine benefit.").must).toEqual(onlySql);
  expect(post("arcade  machine benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
