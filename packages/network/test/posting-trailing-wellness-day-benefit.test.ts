import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["wellness day benefit", "wellness day benefit program", "wellness day provided benefit", "wellness day allowance benefit", "wellness day stipend benefit", "wellness day coverage benefit", "wellness day perk benefit program", "wellness day access benefit program", "wellness day benefit provided", "employee wellness day benefit", "wellness day benefit program provided", "wellness day benefits", "wellness day benefit included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["wellness-day benefit", "wellness-day benefit program", "wellness day benefit package", "includes wellness day benefit", "free wellness day benefit", "wellness day benefit-program", "wellness-day benefit-program", "wellness day-benefit", "wellness-day-benefit", "wellness day-benefit program", "wellness day benefit plan", "wellness day benefit offered", "wellness day benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("wellness day benefit.").must).toEqual(onlySql);
  expect(post("wellness  day benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fitness coaching").must).toEqual([...onlySql, { skill: "fitness_coaching", level: 2 }]);
  expect(post("wellness coaching").must).toEqual([...onlySql, { skill: "wellness_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
