import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["wellness room benefit", "wellness room benefit program", "wellness room provided benefit", "wellness room allowance benefit", "wellness room stipend benefit", "wellness room coverage benefit", "wellness room perk benefit program", "wellness room access benefit program", "wellness room benefit provided", "employee wellness room benefit", "wellness room benefit program provided", "wellness room benefits", "wellness room benefit included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["wellness-room benefit", "wellness-room benefit program", "wellness room benefit package", "includes wellness room benefit", "free wellness room benefit", "wellness room benefit-program", "wellness-room benefit-program", "wellness room-benefit", "wellness-room-benefit", "wellness room-benefit program", "wellness room benefit plan", "wellness room benefit offered", "wellness room benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("wellness room benefit.").must).toEqual(onlySql);
  expect(post("wellness  room benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
