import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["nap room benefit", "nap room benefit program", "nap room provided benefit", "nap room allowance benefit", "nap room stipend benefit", "nap room coverage benefit", "nap room perk benefit program", "nap room access benefit program", "nap room benefit provided", "employee nap room benefit", "nap room benefit program provided", "nap room benefits", "nap room benefit included", "nap room benefit package", "includes nap room benefit", "free nap room benefit", "nap room benefit-program", "nap-room benefit-program", "nap room benefit plan", "nap room benefit offered", "nap room benefits program", "nap room-benefit", "nap-room benefit", "nap-room-benefit", "nap room-benefit program", "nap room benefits package"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["employee nap room benefits", "nap room benefits included", "nap-room benefits", "nap room benefits plan", "nap room benefits offered", "includes nap room benefits", "free nap room benefits", "a nap room benefit", "the nap room benefit", "(nap room benefit)", "nap room benefit?", "nap room benefit:", "nap room benefits program provided", "nap\u2013room benefit", "a nap room benefits", "the nap room benefits", "free nap room benefits program", "includes nap room benefit program", "free nap room benefit program", "nap room benefit available", "nap room benefits available", "employee nap room benefits program", "our nap room benefit", "with nap room benefit", "nap room\u2013benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("nap room benefit.").must).toEqual(onlySql);
  expect(post("nap  room benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
