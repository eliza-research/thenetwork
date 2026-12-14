import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["phone room benefit", "phone room benefit program", "phone room provided benefit", "phone room allowance benefit", "phone room stipend benefit", "phone room coverage benefit", "phone room perk benefit program", "phone room access benefit program", "phone room benefit provided", "employee phone room benefit", "phone room benefit program provided", "phone room benefits", "phone room benefit included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["phone-room benefit", "phone-room benefit program", "phone room benefit package", "includes phone room benefit", "free phone room benefit", "phone room benefit-program", "phone-room benefit-program", "phone room-benefit", "phone-room-benefit", "phone room-benefit program", "phone room benefit plan", "phone room benefit offered", "phone room benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("phone room benefit.").must).toEqual(onlySql);
  expect(post("phone  room benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
