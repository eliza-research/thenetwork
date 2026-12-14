import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["karaoke machine benefit", "karaoke machine benefit program", "karaoke machine provided benefit", "karaoke machine allowance benefit", "karaoke machine stipend benefit", "karaoke machine coverage benefit", "karaoke machine perk benefit program", "karaoke machine access benefit program", "karaoke machine benefit provided", "employee karaoke machine benefit", "karaoke machine benefit program provided", "karaoke machine benefits", "karaoke machine benefit included", "karaoke machine benefit package", "includes karaoke machine benefit", "free karaoke machine benefit", "karaoke machine benefit-program", "karaoke-machine benefit-program", "karaoke machine benefit plan", "karaoke machine benefit offered", "karaoke machine benefits program", "karaoke machine-benefit", "karaoke-machine benefit", "karaoke-machine-benefit", "karaoke machine-benefit program", "karaoke machine benefits package", "employee karaoke machine benefits", "karaoke machine benefits included", "karaoke-machine benefits", "karaoke machine benefits plan", "karaoke machine benefits offered", "includes karaoke machine benefits", "free karaoke machine benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["a karaoke machine benefit", "the karaoke machine benefit", "(karaoke machine benefit)", "karaoke machine benefit?", "karaoke machine benefit:", "karaoke\u2013machine benefit", "a karaoke machine benefits", "the karaoke machine benefits", "free karaoke machine benefits program", "includes karaoke machine benefit program", "free karaoke machine benefit program", "karaoke machine benefit available", "karaoke machine benefits available", "our karaoke machine benefit", "with karaoke machine benefit", "karaoke machine\u2013benefit", "karaoke machine benefit for employees", "karaoke machine benefits for employees", "karaoke machine benefit for staff", "karaoke machine benefits for staff", "karaoke machine benefit for all staff", "karaoke machine benefits for all staff", "karaoke\u2014machine benefit", "karaoke machine\u2014benefit", "karaoke\u2014machine benefits", "karaoke machine\u2014benefits", "karaoke\u2013machine benefits", "karaoke machine\u2013benefits", "karaoke machine-benefits", "karaoke-machine-benefits", "karaoke machine-benefits program", "karaoke-machine benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("karaoke machine benefit.").must).toEqual(onlySql);
  expect(post("karaoke  machine benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
