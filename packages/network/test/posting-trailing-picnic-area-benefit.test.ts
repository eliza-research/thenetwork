import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["picnic area benefit", "picnic area benefit program", "picnic area provided benefit", "picnic area allowance benefit", "picnic area stipend benefit", "picnic area coverage benefit", "picnic area perk benefit program", "picnic area access benefit program", "picnic area benefit provided", "employee picnic area benefit", "picnic area benefit program provided", "picnic area benefits", "picnic area benefit included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["picnic-area benefit", "picnic-area benefit program", "picnic area benefit package", "includes picnic area benefit", "free picnic area benefit", "picnic area benefit-program", "picnic-area benefit-program", "picnic area-benefit", "picnic-area-benefit", "picnic area-benefit program", "picnic area benefit plan", "picnic area benefit offered", "picnic area benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("picnic area benefit.").must).toEqual(onlySql);
  expect(post("picnic  area benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
