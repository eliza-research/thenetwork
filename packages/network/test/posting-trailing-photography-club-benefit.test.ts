import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["photography club benefit", "photography club benefit program", "photography club provided benefit", "photography club allowance benefit", "photography club stipend benefit", "photography club coverage benefit", "photography club perk benefit program", "photography club access benefit program", "photography club benefit provided", "employee photography club benefit", "photography club benefits", "photography club benefit included", "photography club benefit package", "includes photography club benefit", "free photography club benefit", "photography club benefit-program", "photography-club benefit-program", "photography club benefit plan", "photography club benefit offered", "photography club benefits program", "photography club-benefit", "photography-club benefit", "photography-club-benefit", "photography club-benefit program", "photography club benefits package", "employee photography club benefits", "photography club benefits included", "photography-club benefits", "photography club benefits plan", "photography club benefits offered"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["includes photography club benefits", "free photography club benefits", "a photography club benefit", "the photography club benefit", "(photography club benefit)", "photography club benefit?", "photography club benefit:", "photography\u2013club benefit", "a photography club benefits", "the photography club benefits", "free photography club benefits program", "free photography club benefit program", "photography club benefit available", "photography club benefits available", "our photography club benefit", "with photography club benefit", "photography club\u2013benefit", "photography club benefit for employees", "photography club benefits for employees", "photography club benefit for staff", "photography club benefits for staff", "photography club benefit for all staff", "photography club benefits for all staff", "photography\u2014club benefit", "photography club\u2014benefit", "photography\u2014club benefits", "photography club\u2014benefits", "photography\u2013club benefits", "photography club\u2013benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("photography club benefit.").must).toEqual(onlySql);
  expect(post("photography  club benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
