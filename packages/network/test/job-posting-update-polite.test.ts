import { describe, expect, test } from "vitest";
import { isPostingCommand, readPostingText, type JobPosting } from "../src/jobs.ts";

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

describe("job posting update with a polite tail", () => {
  test("a polite tail still reads as an update of the stored posting", () => {
    for (const text of [
      "Update my job post please",
      "Update my data analyst posting please",
      "Change my data analyst posting please",
      "Edit my data analyst posting thanks",
      "Update the pay on my data analyst posting please",
      "Update my job post thank you",
      "Update my job post thanks so much",
      "Update my data analyst post please",
    ]) {
      expect(isPostingCommand(text, ctx.postings), text).toBe(true);
      const step = readPostingText(text, ctx);
      expect(step?.ready, text).toBe(true);
      expect(step?.draft, text).toMatchObject({ id: "job-1", title: "data analyst", payMin: 90, payMax: 120 });
    }
  });

  test("non-job posts and idioms with a polite tail stay unhandled", () => {
    for (const text of [
      "Update my blog post please",
      "Update my blog post, please",
      "edit my blog post thanks",
      "edit my instagram post please",
      "change my mind please",
      "change my job please",
      "she said update my job post please",
      "update my job post please?",
    ]) {
      expect(readPostingText(text, ctx), text).toBeUndefined();
    }
    expect(isPostingCommand("Update my blog post please")).toBe(false);
    expect(isPostingCommand("Update my blog post, please")).toBe(false);
    expect(readPostingText("Update my blog post please", { postings: [], newId: "job-new", storedPosting: () => undefined })).toBeUndefined();
  });
});
