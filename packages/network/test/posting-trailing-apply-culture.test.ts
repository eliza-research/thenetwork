import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, remote, must have SQL, ${tail}`);

test("a trailing apply or resume clause is not a must-have skill", () => {
  expect(post("apply online").must).toEqual([{ skill: "sql", level: 2 }]);
  expect(post("send resume").must).toEqual([{ skill: "sql", level: 2 }]);
  expect(post("send your resume to hr@example.com").must).toEqual([{ skill: "sql", level: 2 }]);
  expect(post("cover letter required").must).toEqual([{ skill: "sql", level: 2 }]);
  expect(post("references required").must).toEqual([{ skill: "sql", level: 2 }]);
});

test("a trailing equal-opportunity or environment clause is not a must-have skill", () => {
  expect(post("equal opportunity employer").must).toEqual([{ skill: "sql", level: 2 }]);
  expect(post("equal opportunity employer, veterans welcome").must).toEqual([{ skill: "sql", level: 2 }]);
  expect(post("startup environment").must).toEqual([{ skill: "sql", level: 2 }]);
  expect(post("fast-paced environment").must).toEqual([{ skill: "sql", level: 2 }]);
  expect(post("competitive salary").must).toEqual([{ skill: "sql", level: 2 }]);
});

test("apply-adjacent skills and a plain list are unchanged", () => {
  expect(post("resume writing").must)
    .toEqual([{ skill: "sql", level: 2 }, { skill: "resume_writing", level: 2 }]);
  expect(post("portfolio management").must)
    .toEqual([{ skill: "sql", level: 2 }, { skill: "portfolio_management", level: 2 }]);
  expect(post("Python").must)
    .toEqual([{ skill: "sql", level: 2 }, { skill: "python", level: 2 }]);
});

test("a genuine skill after an apply or equal-opportunity clause survives", () => {
  expect(post("apply online, Python").must)
    .toEqual([{ skill: "sql", level: 2 }, { skill: "python", level: 2 }]);
  expect(post("equal opportunity employer, veterans welcome, Python").must)
    .toEqual([{ skill: "sql", level: 2 }, { skill: "python", level: 2 }]);
});
