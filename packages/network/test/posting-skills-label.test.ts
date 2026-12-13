import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (label: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, ${label}`);

test("a skills or tech-stack label is the must-have section", () => {
  for (const label of ["skills: SQL, Python", "required skills: SQL, Python", "tech stack: SQL, Python"])
    expect(post(label).must, label).toEqual([{ skill: "sql", level: 2 }, { skill: "python", level: 2 }]);
});

test("a preferred or bonus skills label is the nice-to-have section", () => {
  for (const label of ["preferred skills: SQL, Python", "bonus skills: SQL, Python"])
    expect(post(label).nice, label).toEqual(["sql", "python"]);
});

test("a requirements label is unchanged", () => {
  expect(post("requirements: SQL, Python").must).toEqual([{ skill: "sql", level: 2 }, { skill: "python", level: 2 }]);
});

test("a hyphenated tech-stack label is the must-have section", () => {
  expect(post("tech-stack: SQL, Python").must).toEqual([{ skill: "sql", level: 2 }, { skill: "python", level: 2 }]);
});

test("a reversed skills required label is the must-have section", () => {
  expect(post("skills required: SQL, Python").must).toEqual([{ skill: "sql", level: 2 }, { skill: "python", level: 2 }]);
});
