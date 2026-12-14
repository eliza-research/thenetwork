import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["volleyball court benefit", "volleyball court benefit program", "volleyball court provided benefit", "volleyball court allowance benefit", "volleyball court stipend benefit", "volleyball court coverage benefit", "volleyball court perk benefit program", "volleyball court access benefit program", "volleyball court benefit provided", "employee volleyball court benefit", "volleyball court benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["volleyball court benefit included", "volleyball-court benefit", "volleyball-court benefit program", "volleyball court benefit package", "includes volleyball court benefit", "free volleyball court benefit", "volleyball court benefit-program", "volleyball-court benefit-program", "volleyball court-benefit", "volleyball-court-benefit", "volleyball court-benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("volleyball court benefit.").must).toEqual(onlySql);
  expect(post("volleyball  court benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("sports coaching").must).toEqual([...onlySql, { skill: "sports_coaching", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
