import { describe, expect, test } from "vitest";
import { POSTING_COPY, readPostingText, type JobPosting } from "../src/jobs.ts";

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

describe("posting update command", () => {
  test("an update text reads the changed posting back for a yes", () => {
    const cases: [string, Record<string, unknown>][] = [
      ["Update my data analyst posting to $100k-$130k", { payMin: 100, payMax: 130 }],
      ["Update my data analyst post: 3 openings", { openings: 3 }],
      ["Update my data analyst posting to remote", { mode: "remote" }],
      ["Change the pay on my data analyst posting to $100k-$130k", { payMin: 100, payMax: 130 }],
      ["Change my data analyst posting's pay to $100k-$130k", { payMin: 100, payMax: 130 }],
      ["Change the salary on my data analyst posting to $100k-$130k", { payMin: 100, payMax: 130 }],
      ["Update my data analyst posting — now remote", { mode: "remote" }],
      ["Edit my data analyst posting: $100k-$130k", { payMin: 100, payMax: 130 }],
      ["Update my job post: 3 openings", { openings: 3 }],
      ["Update my job post", { payMin: 90, payMax: 120, openings: 2 }],
    ];
    for (const [text, fields] of cases) {
      const step = readPostingText(text, ctx);
      expect(step?.ready, text).toBe(true);
      expect(step?.draft, text).toMatchObject({ id: "job-1", title: "data analyst", ...fields });
      expect(step?.text, text).toBe(POSTING_COPY.readBack(step!.draft!));
    }
  });

  test("a single salary amount asks for the pay range instead of reading back the stored range", () => {
    const step = readPostingText("Change the salary on my data analyst posting to $100k", ctx);
    expect(step?.ready).toBe(false);
    expect(step?.text).toBe(POSTING_COPY.askPay);
    expect(step?.draft).toMatchObject({ id: "job-1", title: "data analyst" });
    expect(step?.draft?.payMin).toBeUndefined();
    expect(step?.draft?.payMax).toBeUndefined();
  });

  test("a refusal, a question, or an idiom about updating does not start an update", () => {
    for (const text of [
      "don't update my data analyst posting",
      "can you update my data analyst posting?",
      "should I update my data analyst posting to remote?",
      "change my mind about the data analyst posting",
      "change our minds about the data analyst posting",
      "change the subject of my data analyst posting",
      "change my opinion about the data analyst posting",
      "change my job, I hate it",
      "change my post-work plans",
      "change my job",
      "edit my post",
    ]) {
      expect(readPostingText(text, ctx), text).toBeUndefined();
      expect(readPostingText(text, { ...ctx, postings: [] }), text).toBeUndefined();
    }
  });
});
