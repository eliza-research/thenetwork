import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["summer fridays benefit", "summer fridays benefit program", "summer fridays provided benefit", "summer fridays allowance benefit", "summer fridays stipend benefit", "summer fridays coverage benefit", "summer fridays perk benefit program", "summer fridays access benefit program", "summer fridays benefit provided", "employee summer fridays benefit", "summer fridays benefit program provided", "summer fridays benefits", "summer fridays benefit included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["summer-fridays benefit", "summer-fridays benefit program", "summer fridays benefit package", "includes summer fridays benefit", "free summer fridays benefit", "summer fridays benefit-program", "summer-fridays benefit-program", "summer fridays-benefit", "summer-fridays-benefit", "summer fridays-benefit program", "summer fridays benefit plan", "summer fridays benefit offered", "summer fridays benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("summer fridays benefit.").must).toEqual(onlySql);
  expect(post("summer  fridays benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
