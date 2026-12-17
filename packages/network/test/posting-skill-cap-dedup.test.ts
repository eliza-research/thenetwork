import { expect, test } from "vitest";
import { parsePosting, postingFromDraft, postingProblem } from "../src/jobs.ts";

test("a skill repeated across two labelled sections does not count twice toward the twelve-skill cap", () => {
  // 7 unique skills named once under "requirements:" and again under "must have:" (14 raw
  // mentions, 7 unique): postingFacts stores one row per skill (highest level wins), so the
  // cap must count unique skills, not raw entries. Goes through the real text-parsing path
  // (parsePosting -> postingFromDraft -> postingProblem), not a hand-built JobPosting.
  const skills = "SQL, Python, R, Excel, Tableau, Looker, dbt";
  const text = `We're hiring a data analyst, $90k-$120k, remote. Requirements: ${skills}; Must have: ${skills}`;
  const draft = parsePosting(text);
  const posting = postingFromDraft({ ...draft, id: "job-1" }, "mgr", 1);
  expect(posting).toBeDefined();
  expect(postingProblem(posting!)).toBeUndefined();
});

test("thirteen genuinely distinct must-have skills parsed from text is still invalid_skills", () => {
  const names = [
    "sql", "python", "r", "excel", "tableau", "looker", "dbt",
    "redis", "kafka", "rust", "golang", "scala", "spark",
  ].join(", ");
  const text = `We're hiring a data analyst, $90k-$120k, remote. Must have: ${names}`;
  const draft = parsePosting(text);
  const posting = postingFromDraft({ ...draft, id: "job-1" }, "mgr", 1);
  expect(posting).toBeDefined();
  expect(postingProblem(posting!)).toBe("invalid_skills");
});
