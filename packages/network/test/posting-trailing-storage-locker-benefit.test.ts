import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["storage locker benefit", "storage locker benefit program", "storage locker provided benefit", "storage locker allowance benefit", "storage locker stipend benefit", "storage locker coverage benefit", "storage locker perk benefit program", "storage locker access benefit program", "storage locker benefit provided", "employee storage locker benefit", "storage locker benefit program provided", "storage locker benefits", "storage locker benefit included", "storage locker benefit package", "includes storage locker benefit", "free storage locker benefit", "storage locker benefit-program", "storage-locker benefit-program", "storage locker benefit plan", "storage locker benefit offered", "storage locker benefits program", "storage locker-benefit", "storage-locker benefit", "storage-locker-benefit", "storage locker-benefit program", "storage locker benefits package", "employee storage locker benefits", "storage locker benefits included", "storage-locker benefits", "storage locker benefits plan", "storage locker benefits offered", "includes storage locker benefits", "free storage locker benefits", "a storage locker benefit", "the storage locker benefit", "(storage locker benefit)", "storage locker benefit?", "storage locker benefit:", "storage locker benefits program provided", "storage\u2013locker benefit", "a storage locker benefits", "the storage locker benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free storage locker benefits program", "includes storage locker benefit program", "free storage locker benefit program", "storage locker benefit available", "storage locker benefits available", "employee storage locker benefits program", "our storage locker benefit", "with storage locker benefit", "storage locker\u2013benefit", "storage locker benefit for employees", "storage locker benefits for employees", "storage locker benefit for all employees", "storage locker benefit for staff", "storage locker benefits for staff", "storage locker benefit for all staff", "storage locker benefits for all staff", "storage\u2014locker benefit", "storage locker\u2014benefit", "storage\u2014locker benefits", "storage locker\u2014benefits", "storage\u2013locker benefits", "storage locker\u2013benefits", "storage locker-benefits", "storage-locker-benefits", "storage locker-benefits program", "storage-locker benefits program", "storage locker benefits for all employees", "storage-locker benefit program", "storage-locker benefit plan", "storage-locker benefits plan", "storage locker benefit programs", "storage locker benefits programs", "storage locker benefits-program", "storage\u2013locker benefit program", "storage\u2014locker benefit program", "a storage locker benefit program", "the storage locker benefit program", "a storage locker benefits program", "storage\u2013locker\u2013benefit", "storage\u2013locker\u2013benefits", "storage\u2014locker\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("storage locker benefit.").must).toEqual(onlySql);
  expect(post("storage  locker benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
