import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["early fridays benefit", "early fridays benefit program", "early fridays provided benefit", "early fridays allowance benefit", "early fridays stipend benefit", "early fridays coverage benefit", "early fridays perk benefit program", "early fridays access benefit program", "early fridays benefit provided", "employee early fridays benefit", "early fridays benefit program provided", "early fridays benefits", "early fridays benefit included", "early fridays benefit package", "includes early fridays benefit", "free early fridays benefit", "early fridays benefit-program", "early-fridays benefit-program", "early fridays benefit plan", "early fridays benefit offered", "early fridays benefits program", "early fridays-benefit", "early-fridays benefit", "early-fridays-benefit", "early fridays-benefit program", "early fridays benefits package"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["employee early fridays benefits", "early fridays benefits included", "early-fridays benefits", "early fridays benefits plan", "early fridays benefits offered", "includes early fridays benefits", "free early fridays benefits", "a early fridays benefit", "the early fridays benefit", "(early fridays benefit)", "early fridays benefit?", "early fridays benefit:", "early fridays benefits program provided", "early\u2013fridays benefit", "a early fridays benefits", "the early fridays benefits", "free early fridays benefits program", "includes early fridays benefit program", "free early fridays benefit program", "early fridays benefit available", "early fridays benefits available", "employee early fridays benefits program", "our early fridays benefit", "with early fridays benefit", "early fridays\u2013benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("early fridays benefit.").must).toEqual(onlySql);
  expect(post("early  fridays benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
