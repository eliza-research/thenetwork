import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["holiday dinner benefit", "holiday dinner benefit program", "holiday dinner provided benefit", "holiday dinner allowance benefit", "holiday dinner stipend benefit", "holiday dinner coverage benefit", "holiday dinner perk benefit program", "holiday dinner access benefit program", "holiday dinner benefit provided", "employee holiday dinner benefit", "holiday dinner benefit program provided", "holiday dinner benefits", "holiday dinner benefit included", "holiday dinner benefit package", "includes holiday dinner benefit", "free holiday dinner benefit", "holiday dinner benefit-program", "holiday-dinner benefit-program", "holiday dinner benefit plan", "holiday dinner benefit offered", "holiday dinner benefits program", "holiday dinner-benefit", "holiday-dinner benefit", "holiday-dinner-benefit", "holiday dinner-benefit program", "holiday dinner benefits package", "employee holiday dinner benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["holiday dinner benefits included", "holiday-dinner benefits", "holiday dinner benefits plan", "holiday dinner benefits offered", "includes holiday dinner benefits", "free holiday dinner benefits", "a holiday dinner benefit", "the holiday dinner benefit", "(holiday dinner benefit)", "holiday dinner benefit?", "holiday dinner benefit:", "holiday dinner benefits program provided", "holiday\u2013dinner benefit", "a holiday dinner benefits", "the holiday dinner benefits", "free holiday dinner benefits program", "includes holiday dinner benefit program", "free holiday dinner benefit program", "holiday dinner benefit available", "holiday dinner benefits available", "employee holiday dinner benefits program", "our holiday dinner benefit", "with holiday dinner benefit", "holiday dinner\u2013benefit", "holiday dinner benefit for employees", "holiday dinner benefits for employees", "holiday dinner benefit for all employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("holiday dinner benefit.").must).toEqual(onlySql);
  expect(post("holiday  dinner benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
