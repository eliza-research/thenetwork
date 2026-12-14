import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["volunteer day benefit", "volunteer day benefit program", "volunteer day provided benefit", "volunteer day allowance benefit", "volunteer day stipend benefit", "volunteer day coverage benefit", "volunteer day perk benefit program", "volunteer day access benefit program", "volunteer day benefit provided", "employee volunteer day benefit", "volunteer day benefit program provided", "volunteer day benefits", "volunteer day benefit included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["volunteer-day benefit", "volunteer-day benefit program", "volunteer day benefit package", "includes volunteer day benefit", "free volunteer day benefit", "volunteer day benefit-program", "volunteer-day benefit-program", "volunteer day-benefit", "volunteer-day-benefit", "volunteer day-benefit program", "volunteer day benefit plan", "volunteer day benefit offered", "volunteer day benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("volunteer day benefit.").must).toEqual(onlySql);
  expect(post("volunteer  day benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
