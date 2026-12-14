import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["popcorn machine benefit", "popcorn machine benefit program", "popcorn machine provided benefit", "popcorn machine allowance benefit", "popcorn machine stipend benefit", "popcorn machine coverage benefit", "popcorn machine perk benefit program", "popcorn machine access benefit program", "popcorn machine benefit provided", "employee popcorn machine benefit", "popcorn machine benefit program provided", "popcorn machine benefits", "popcorn machine benefit included", "popcorn machine benefit package", "includes popcorn machine benefit", "free popcorn machine benefit", "popcorn machine benefit-program", "popcorn-machine benefit-program", "popcorn machine benefit plan", "popcorn machine benefit offered", "popcorn machine benefits program", "popcorn machine-benefit", "popcorn-machine benefit", "popcorn-machine-benefit", "popcorn machine-benefit program", "popcorn machine benefits package", "employee popcorn machine benefits", "popcorn machine benefits included", "popcorn-machine benefits", "popcorn machine benefits plan", "popcorn machine benefits offered", "includes popcorn machine benefits", "popcorn-machine benefit program", "popcorn-machine benefit plan", "popcorn-machine benefits plan", "popcorn machine benefit programs", "popcorn machine benefits programs", "popcorn machine benefits-program", "popcorn\u2013machine benefit program", "popcorn\u2014machine benefit program", "a popcorn machine benefit program", "the popcorn machine benefit program", "a popcorn machine benefits program", "popcorn\u2013machine\u2013benefit", "popcorn\u2013machine\u2013benefits", "popcorn\u2014machine\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free popcorn machine benefits", "a popcorn machine benefit", "the popcorn machine benefit", "(popcorn machine benefit)", "popcorn machine benefit?", "popcorn machine benefit:", "popcorn\u2013machine benefit", "a popcorn machine benefits", "the popcorn machine benefits", "free popcorn machine benefits program", "includes popcorn machine benefit program", "free popcorn machine benefit program", "popcorn machine benefit available", "popcorn machine benefits available", "our popcorn machine benefit", "with popcorn machine benefit", "popcorn machine\u2013benefit", "popcorn machine benefit for employees", "popcorn machine benefits for employees", "popcorn machine benefit for staff", "popcorn machine benefits for staff", "popcorn machine benefit for all staff", "popcorn machine benefits for all staff", "popcorn\u2014machine benefit", "popcorn machine\u2014benefit", "popcorn\u2014machine benefits", "popcorn machine\u2014benefits", "popcorn\u2013machine benefits", "popcorn machine\u2013benefits", "popcorn machine-benefits", "popcorn-machine-benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("popcorn machine benefit.").must).toEqual(onlySql);
  expect(post("popcorn  machine benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("catering operations").must).toEqual([...onlySql, { skill: "catering_operations", level: 2 }]);
  expect(post("food service").must).toEqual([...onlySql, { skill: "food_service", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
