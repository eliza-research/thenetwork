import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["lasik benefit", "lasik benefit program", "lasik provided benefit", "lasik allowance benefit", "lasik stipend benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["lasik coverage benefit", "lasik perk benefit program", "lasik access benefit program", "lasik benefit provided", "employee lasik benefit", "lasik benefit program provided", "lasik benefits", "lasik benefit included", "lasik-benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation still filters", () => {
  expect(post("lasik benefit.").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("eye care services").must).toEqual([...onlySql, { skill: "eye_care_services", level: 2 }]);
  expect(post("health coaching").must).toEqual([...onlySql, { skill: "health_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
