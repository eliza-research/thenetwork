import { describe, expect, test } from "vitest";
import { isPostingCommand, POSTING_COPY, readPostingText, type JobPosting } from "../src/jobs.ts";

// peon-postings.integration.test.ts: "a leading please still reads a job
// posting command" and "change and edit update a job posting". A
// thanks-headed form of the same update text is the same explicit command
// from the manager (spec/postingPolicy.md: only the manager's own text
// controls a job posting).
describe("job posting update with a thanks head", () => {
  const stored: JobPosting = {
    id: "job-1", managerId: "mgr", title: "data analyst", family: "data_analyst",
    openings: 2, payMin: 90, payMax: 120, mode: "hybrid", area: "brooklyn",
    must: [{ skill: "sql", level: 2 }], nice: [], status: "active", createdAt: 1, updatedAt: 1,
  };
  const ctx = {
    postings: [{ id: "job-1", seat: "seat-1", title: "data analyst", active: true, openings: 2 }],
    newId: "job-new",
    storedPosting: (id: string) => (id === "job-1" ? stored : undefined),
  };

  test("a thanks-headed update text reads back the edited posting", () => {
    const cases: [string, Record<string, unknown>][] = [
      ["thanks, update my job post: 3 openings", { openings: 3 }],
      ["thx, update my job post: 3 openings", { openings: 3 }],
      ["ty, edit my data analyst posting", { payMin: 90, payMax: 120, openings: 2 }],
      ["thank you, update my data analyst posting to $100k-$130k", { payMin: 100, payMax: 130 }],
      ["thanks so much, change the pay on my data analyst posting to $100k-$130k", { payMin: 100, payMax: 130 }],
      ["thanks a lot, edit my data analyst posting: $100k-$130k", { payMin: 100, payMax: 130 }],
      ["thanks, update my job post", { payMin: 90, payMax: 120, openings: 2 }],
      ["update my job post: 3 openings", { openings: 3 }],
    ];
    for (const [body, fields] of cases) {
      expect(isPostingCommand(body), body).toBe(true);
      const step = readPostingText(body, ctx);
      expect(step?.ready, body).toBe(true);
      expect(step?.draft, body).toMatchObject({ id: "job-1", title: "data analyst", ...fields });
      expect(step?.text, body).toBe(POSTING_COPY.readBack(step!.draft!));
    }
  });

  test("quoted, refused and non-job forms stay unread", () => {
    for (const body of [
      '"thanks, update my job post: 3 openings"',
      '"thx, update my job post: 3 openings"',
      "no thx, update my job post: 3 openings",
      "thx, don't update my data analyst posting",
      "she said thanks, update my job post: 3 openings",
      "no thanks, update my job post: 3 openings",
      "thanks, don't update my data analyst posting",
      "thanks for updating my job post",
      "thanks, update my job post?",
      "thanks, edit my blog post, thanks",
      "thanks, change my mind about the data analyst posting",
    ]) {
      expect(isPostingCommand(body), body).toBe(false);
      expect(readPostingText(body, ctx), body).toBeUndefined();
    }
  });
});
