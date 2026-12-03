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

describe("posting close command", () => {
  test("a close text with a polite wrapper still reads back the close for a yes", () => {
    for (const text of [
      "Close my data analyst post",
      "close my data analyst post please",
      "please close my data analyst post",
      "take down my data analyst post please",
      "close my data analyst post thank you",
    ]) {
      const step = readPostingText(text, ctx);
      expect(step?.text, text).toBe(POSTING_COPY.readBackClose("data analyst"));
      expect(step?.ready, text).toBe(true);
      expect(step?.draft, text).toMatchObject({ close: true, id: "job-1" });
    }
  });

  test("a refusal or a question about closing does not start a close", () => {
    for (const text of [
      "don't close my data analyst post",
      "please don't close my data analyst post",
      "close my data analyst post please don't",
      "can you close my data analyst post?",
    ]) {
      expect(readPostingText(text, ctx), text).toBeUndefined();
    }
  });
});
