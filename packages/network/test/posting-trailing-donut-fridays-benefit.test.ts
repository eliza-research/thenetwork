import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["donut fridays benefit", "donut fridays benefit program", "donut fridays provided benefit", "donut fridays allowance benefit", "donut fridays stipend benefit", "donut fridays coverage benefit", "donut fridays perk benefit program", "donut fridays access benefit program", "donut fridays benefit provided", "employee donut fridays benefit", "donut fridays benefit program provided", "donut fridays benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["donut fridays benefit included", "donut-fridays benefit", "donut-fridays benefit program", "donut fridays benefit package", "includes donut fridays benefit", "free donut fridays benefit", "donut fridays benefit-program", "donut-fridays benefit-program", "donut fridays-benefit", "donut-fridays-benefit", "donut fridays-benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("donut fridays benefit.").must).toEqual(onlySql);
  expect(post("donut  fridays benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("catering operations").must).toEqual([...onlySql, { skill: "catering_operations", level: 2 }]);
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
