import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["farmers market benefit", "farmers market benefit program", "farmers market provided benefit", "farmers market allowance benefit", "farmers market stipend benefit", "farmers market coverage benefit", "farmers market perk benefit program", "farmers market access benefit program", "farmers market benefit provided", "employee farmers market benefit", "farmers market benefit program provided", "farmers market benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["farmers market benefit included", "farmers-market benefit", "farmers-market benefit program", "farmers market benefit package", "includes farmers market benefit", "free farmers market benefit", "farmers market benefit-program", "farmers-market benefit-program", "farmers market-benefit", "farmers-market-benefit", "farmers market-benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("farmers market benefit.").must).toEqual(onlySql);
  expect(post("farmers  market benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("food service").must).toEqual([...onlySql, { skill: "food_service", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
