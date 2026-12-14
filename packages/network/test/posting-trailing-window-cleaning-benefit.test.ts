import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["window cleaning benefit", "window cleaning benefit program", "window cleaning provided benefit", "window cleaning allowance benefit", "window cleaning stipend benefit", "window cleaning coverage benefit", "window cleaning perk benefit program", "window cleaning access benefit program", "window cleaning benefit provided", "employee window cleaning benefit", "window cleaning benefit program provided", "window cleaning benefits", "window cleaning benefit included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["window-cleaning benefit", "window-cleaning benefit program", "window cleaning benefit package", "includes window cleaning benefit", "free window cleaning benefit", "window cleaning benefit-program", "window-cleaning benefit-program", "window cleaning-benefit", "window-cleaning-benefit", "window cleaning-benefit program", "window cleaning benefit plan", "window cleaning benefit offered", "window cleaning benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("window cleaning benefit.").must).toEqual(onlySql);
  expect(post("window  cleaning benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
