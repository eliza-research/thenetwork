import { describe, expect, test } from "vitest";
import { POSTING_COPY, isPostingCommand, readPostingText, type JobPosting } from "../src/jobs.ts";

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

describe("posting position command", () => {
  test("close, filled, and update read position like role", () => {
    expect(readPostingText("close my data analyst role", ctx)?.draft)
      .toMatchObject({ close: true, id: "job-1" });
    const close = readPostingText("close my data analyst position", ctx);
    expect(close?.text).toBe(POSTING_COPY.readBackClose("data analyst"));
    expect(close?.draft).toMatchObject({ close: true, id: "job-1" });
    expect(readPostingText("we filled the data analyst position", ctx)?.draft)
      .toMatchObject({ close: true, closeReason: "filled", id: "job-1" });
    expect(isPostingCommand("update my data analyst position: 3 openings")).toBe(true);
  });

  test("a question or a refused close is not a position command", () => {
    expect(readPostingText("close my data analyst position?", ctx)).toBeUndefined();
    expect(isPostingCommand("don't close my data analyst position")).toBe(false);
  });
});
