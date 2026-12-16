import { expect, test } from "vitest";
import { postingProblem, type JobPosting } from "../src/jobs.ts";

const base: JobPosting = {
  id: "job-1", managerId: "mgr", title: "data analyst", family: "data_analyst",
  openings: 1, payMin: 90, payMax: 120, mode: "remote",
  must: [], nice: [], status: "active", createdAt: 1, updatedAt: 1,
};

test("a repeated must-have skill does not count twice toward the twelve-skill cap", () => {
  // 13 entries naming only 2 unique skills: postingFacts stores one row per skill
  // (the highest level wins), so the cap must count unique skills, not raw entries.
  const must = Array.from({ length: 13 }, (_, i) => ({ skill: i % 2 === 0 ? "sql" : "python", level: 2 }));
  expect(postingProblem({ ...base, must })).toBeUndefined();
});

test("a repeated nice-to-have skill does not count twice toward the twelve-skill cap", () => {
  const nice = Array.from({ length: 13 }, (_, i) => (i % 2 === 0 ? "dbt" : "looker"));
  expect(postingProblem({ ...base, nice })).toBeUndefined();
});

test("more than twelve distinct must-have skills is still invalid_skills", () => {
  const must = Array.from({ length: 13 }, (_, i) => ({ skill: `skill_${i}`, level: 2 }));
  expect(postingProblem({ ...base, must })).toBe("invalid_skills");
});

test("more than twelve distinct nice-to-have skills is still invalid_skills", () => {
  const nice = Array.from({ length: 13 }, (_, i) => `skill_${i}`);
  expect(postingProblem({ ...base, nice })).toBe("invalid_skills");
});
