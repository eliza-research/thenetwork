import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["pumping room benefit", "pumping room benefit program", "pumping room provided benefit", "pumping room allowance benefit", "pumping room stipend benefit", "pumping room coverage benefit", "pumping room perk benefit program", "pumping room access benefit program", "pumping room benefit provided", "employee pumping room benefit", "pumping room benefit program provided", "pumping room benefits", "pumping room benefit included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["pumping-room benefit", "pumping-room benefit program", "pumping room benefit package", "includes pumping room benefit", "free pumping room benefit", "pumping room benefit-program", "pumping-room benefit-program", "pumping room-benefit", "pumping-room-benefit", "pumping room-benefit program", "pumping room benefit plan", "pumping room benefit offered", "pumping room benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("pumping room benefit.").must).toEqual(onlySql);
  expect(post("pumping  room benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
