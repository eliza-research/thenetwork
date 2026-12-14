import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["onsite childcare benefit", "onsite childcare benefit program", "onsite childcare provided benefit", "onsite childcare allowance benefit", "onsite childcare stipend benefit", "onsite childcare coverage benefit", "onsite childcare perk benefit program", "onsite childcare access benefit program", "onsite childcare benefit provided", "employee onsite childcare benefit", "onsite childcare benefits", "onsite childcare benefit included", "onsite-childcare benefit", "onsite-childcare benefit program", "onsite childcare benefit package", "includes onsite childcare benefit", "free onsite childcare benefit", "onsite childcare benefit-program", "onsite-childcare benefit-program", "onsite childcare-benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["onsite-childcare-benefit", "onsite childcare-benefit program", "onsite childcare benefit plan", "onsite childcare benefit offered", "onsite childcare benefits program", "onsite childcare benefits package", "employee onsite childcare benefits", "onsite childcare benefits included", "onsite-childcare benefits", "onsite childcare benefits plan", "onsite childcare benefits offered", "includes onsite childcare benefits", "free onsite childcare benefits", "a onsite childcare benefit", "the onsite childcare benefit", "(onsite childcare benefit)", "onsite childcare benefit?", "onsite childcare benefit:", "onsite\u2013childcare benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("onsite childcare benefit.").must).toEqual(onlySql);
  expect(post("onsite  childcare benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("child development").must).toEqual([...onlySql, { skill: "child_development", level: 2 }]);
  expect(post("scheduling coordination").must).toEqual([...onlySql, { skill: "scheduling_coordination", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
