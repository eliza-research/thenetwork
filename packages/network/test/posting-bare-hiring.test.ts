import { describe, expect, test } from "vitest";
import { isPostingCommand, readPostingText } from "../src/jobs.ts";

const ctx = {
  postings: [],
  newId: "job-new",
  storedPosting: () => undefined,
};

describe("posting registration: a bare hiring text", () => {
  test("a bare hiring text with a title and pay range reads back the post for a yes", () => {
    for (const text of [
      "Hiring a data analyst, 2 openings, $90k-$120k, remote",
      "Hiring 2 data analysts, $90k-$120k, remote",
      "Hiring a data analyst, $90k-$120k, hybrid in Brooklyn",
      "hiring an operations manager, $80k-$100k, remote",
    ]) {
      const step = readPostingText(text, ctx);
      expect(step?.ready, text).toBe(true);
      expect(step?.text, text).toMatch(/Reply yes to post it/);
      expect(step?.draft, text).toMatchObject({ id: "job-new" });
      expect(isPostingCommand(text), text).toBe(true);
    }
  });

  test("a hiring mention without a stated pay range does not start a post", () => {
    for (const text of [
      "Hiring a data analyst is expensive",
      "Hiring is hard these days",
      "Are you hiring a data analyst?",
      "My friend is hiring a data analyst, $90k-$120k",
      "hiring freeze, salaries $90k-$120k",
      "Hiring managers pay $90k-$120k for this role",
      "Hiring a data analyst, $90k-$120k?",
      "Hiring a data analyst is expensive, $90k-$120k",
      "Hiring 2 baristas, $18-$22/hr",
    ]) {
      expect(readPostingText(text, ctx), text).toBeUndefined();
      expect(isPostingCommand(text), text).toBe(false);
    }
  });
});
