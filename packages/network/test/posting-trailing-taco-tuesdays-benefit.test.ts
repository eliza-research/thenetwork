import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["taco tuesdays benefit", "taco tuesdays benefit program", "taco tuesdays provided benefit", "taco tuesdays allowance benefit", "taco tuesdays stipend benefit", "taco tuesdays coverage benefit", "taco tuesdays perk benefit program", "taco tuesdays access benefit program", "taco tuesdays benefit provided", "employee taco tuesdays benefit", "taco tuesdays benefit program provided", "taco tuesdays benefits", "taco tuesdays benefit included", "taco tuesdays benefit package", "includes taco tuesdays benefit", "free taco tuesdays benefit", "taco tuesdays benefit-program", "taco-tuesdays benefit-program", "taco tuesdays benefit plan", "taco tuesdays benefit offered", "taco tuesdays benefits program", "taco tuesdays-benefit", "taco-tuesdays benefit", "taco-tuesdays-benefit", "taco tuesdays-benefit program", "taco tuesdays benefits package"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["employee taco tuesdays benefits", "taco tuesdays benefits included", "taco-tuesdays benefits", "taco tuesdays benefits plan", "taco tuesdays benefits offered", "includes taco tuesdays benefits", "free taco tuesdays benefits", "a taco tuesdays benefit", "the taco tuesdays benefit", "(taco tuesdays benefit)", "taco tuesdays benefit?", "taco tuesdays benefit:", "taco tuesdays benefits program provided", "taco\u2013tuesdays benefit", "a taco tuesdays benefits", "the taco tuesdays benefits", "free taco tuesdays benefits program", "includes taco tuesdays benefit program", "free taco tuesdays benefit program", "taco tuesdays benefit available", "taco tuesdays benefits available", "employee taco tuesdays benefits program", "our taco tuesdays benefit", "with taco tuesdays benefit", "taco tuesdays\u2013benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("taco tuesdays benefit.").must).toEqual(onlySql);
  expect(post("taco  tuesdays benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("catering operations").must).toEqual([...onlySql, { skill: "catering_operations", level: 2 }]);
  expect(post("food service").must).toEqual([...onlySql, { skill: "food_service", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
