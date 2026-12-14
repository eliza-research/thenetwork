import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["nursing room benefit", "nursing room benefit program", "nursing room provided benefit", "nursing room allowance benefit", "nursing room stipend benefit", "nursing room coverage benefit", "nursing room perk benefit program", "nursing room access benefit program", "nursing room benefit provided", "employee nursing room benefit", "nursing room benefit program provided", "nursing room benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["nursing room benefit included", "nursing-room benefit", "nursing-room benefit program", "nursing room benefit package", "includes nursing room benefit", "free nursing room benefit", "nursing room benefit-program", "nursing-room benefit-program", "nursing room-benefit", "nursing-room-benefit", "nursing room-benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("nursing room benefit.").must).toEqual(onlySql);
  expect(post("nursing  room benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
