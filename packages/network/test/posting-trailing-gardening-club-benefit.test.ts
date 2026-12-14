import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["gardening club benefit", "gardening club benefit program", "gardening club provided benefit", "gardening club allowance benefit", "gardening club stipend benefit", "gardening club coverage benefit", "gardening club perk benefit program", "gardening club access benefit program", "gardening club benefit provided", "employee gardening club benefit", "gardening club benefit program provided", "gardening club benefits", "gardening club benefit included", "gardening club benefit package", "includes gardening club benefit", "free gardening club benefit", "gardening club benefit-program", "gardening-club benefit-program", "gardening club benefit plan", "gardening club benefit offered", "gardening club benefits program", "gardening club-benefit", "gardening-club benefit", "gardening-club-benefit", "gardening club-benefit program", "gardening club benefits package", "employee gardening club benefits", "gardening club benefits included", "gardening-club benefits", "gardening club benefits plan", "gardening club benefits offered", "includes gardening club benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free gardening club benefits", "a gardening club benefit", "the gardening club benefit", "(gardening club benefit)", "gardening club benefit?", "gardening club benefit:", "gardening club benefits program provided", "gardening\u2013club benefit", "a gardening club benefits", "the gardening club benefits", "free gardening club benefits program", "includes gardening club benefit program", "free gardening club benefit program", "gardening club benefit available", "gardening club benefits available", "employee gardening club benefits program", "our gardening club benefit", "with gardening club benefit", "gardening club\u2013benefit", "gardening club benefit for employees", "gardening club benefits for employees", "gardening club benefit for all employees", "gardening club benefit for staff", "gardening club benefits for staff", "gardening club benefit for all staff", "gardening club benefits for all staff", "gardening\u2014club benefit", "gardening club\u2014benefit", "gardening\u2014club benefits", "gardening club\u2014benefits", "gardening\u2013club benefits", "gardening club\u2013benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("gardening club benefit.").must).toEqual(onlySql);
  expect(post("gardening  club benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
