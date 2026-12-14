import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["hotel stay benefit", "hotel stay benefit program", "hotel stay provided benefit", "hotel stay allowance benefit", "hotel stay stipend benefit", "hotel stay coverage benefit", "hotel stay perk benefit program", "hotel stay access benefit program", "hotel stay benefit provided", "employee hotel stay benefit", "hotel stay benefit program provided", "hotel stay benefits", "hotel stay benefit included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["hotel-stay benefit", "hotel-stay benefit program", "hotel stay benefit package", "includes hotel stay benefit", "free hotel stay benefit", "hotel stay benefit-program", "hotel-stay benefit-program", "hotel stay-benefit", "hotel-stay-benefit", "hotel stay-benefit program", "hotel stay benefit plan", "hotel stay benefit offered", "hotel stay benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("hotel stay benefit.").must).toEqual(onlySql);
  expect(post("hotel  stay benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("travel planning").must).toEqual([...onlySql, { skill: "travel_planning", level: 2 }]);
  expect(post("hospitality management").must).toEqual([...onlySql, { skill: "hospitality_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
