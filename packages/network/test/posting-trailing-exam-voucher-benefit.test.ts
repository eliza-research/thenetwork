import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["exam voucher benefit", "exam voucher benefit program", "exam voucher provided benefit", "exam voucher allowance benefit", "exam voucher stipend benefit", "exam voucher coverage benefit", "exam voucher perk benefit program", "exam voucher access benefit program", "exam voucher benefit provided", "employee exam voucher benefit", "exam voucher benefit program provided", "exam voucher benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["exam voucher benefit included", "exam-voucher benefit", "exam-voucher benefit program", "exam voucher benefit package", "includes exam voucher benefit", "free exam voucher benefit", "exam voucher benefit-program", "exam-voucher benefit-program", "exam voucher-benefit", "exam-voucher-benefit", "exam voucher-benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("exam voucher benefit.").must).toEqual(onlySql);
  expect(post("exam  voucher benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("course design").must).toEqual([...onlySql, { skill: "course_design", level: 2 }]);
  expect(post("training delivery").must).toEqual([...onlySql, { skill: "training_delivery", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
