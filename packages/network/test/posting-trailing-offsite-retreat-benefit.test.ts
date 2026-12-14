import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["offsite retreat benefit", "offsite retreat benefit program", "offsite retreat provided benefit", "offsite retreat allowance benefit", "offsite retreat stipend benefit", "offsite retreat coverage benefit", "offsite retreat perk benefit program", "offsite retreat access benefit program", "offsite retreat benefit provided", "employee offsite retreat benefit", "offsite retreat benefit program provided", "offsite retreat benefits", "offsite retreat benefit included", "offsite retreat benefit package", "includes offsite retreat benefit", "free offsite retreat benefit", "offsite retreat benefit-program", "offsite-retreat benefit-program", "offsite retreat benefit plan", "offsite retreat benefit offered", "offsite retreat benefits program", "offsite retreat-benefit", "offsite-retreat benefit", "offsite-retreat-benefit", "offsite retreat-benefit program", "offsite retreat benefits package"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["employee offsite retreat benefits", "offsite retreat benefits included", "offsite-retreat benefits", "offsite retreat benefits plan", "offsite retreat benefits offered", "includes offsite retreat benefits", "free offsite retreat benefits", "a offsite retreat benefit", "the offsite retreat benefit", "(offsite retreat benefit)", "offsite retreat benefit?", "offsite retreat benefit:", "offsite\u2013retreat benefit", "a offsite retreat benefits", "the offsite retreat benefits", "free offsite retreat benefits program", "includes offsite retreat benefit program", "free offsite retreat benefit program", "offsite retreat benefit available", "offsite retreat benefits available", "our offsite retreat benefit", "with offsite retreat benefit", "offsite retreat\u2013benefit", "offsite retreat benefit for employees", "offsite retreat benefits for employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("offsite retreat benefit.").must).toEqual(onlySql);
  expect(post("offsite  retreat benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
