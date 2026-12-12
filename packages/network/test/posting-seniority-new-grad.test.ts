import { expect, test } from "vitest";
import { parsePosting, postingFromDraft, postingReplyQualified, readPostingText } from "../src/jobs.ts";

test("a new-grad role reads at entry seniority like a junior role", () => {
  expect(parsePosting("We're hiring a new grad data analyst, $90k-$120k, remote").seniority).toBe(1);
  expect(parsePosting("We're hiring a new graduate data analyst, $90k-$120k, remote").seniority).toBe(1);
  expect(parsePosting("We're hiring a recent graduate data analyst, $90k-$120k, remote").seniority).toBe(1);
  expect(parsePosting("We're hiring a recent grad data analyst, $90k-$120k, remote").seniority).toBe(1);
});

test("existing seniority readings are unchanged", () => {
  expect(parsePosting("We're hiring a junior data analyst, $90k-$120k, remote").seniority).toBe(1);
  expect(parsePosting("We're hiring an entry level data analyst, $90k-$120k, remote").seniority).toBe(1);
  expect(parsePosting("We're hiring a senior data analyst, $90k-$120k, remote").seniority).toBe(3);
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote").seniority).toBeUndefined();
});

test("a new graduate mentioned as a colleague or excluded applicant does not set the role level", () => {
  for (const detail of [
    "mentoring new grads", "training her recent graduates", "working with recent grads and interns",
    "not a new grad", "new grads welcome", "for our new grad program",
  ]) {
    const step = readPostingText("We're hiring a lead designer " + detail + ", $90k-$120k, remote", {
      postings: [], storedPosting: () => undefined, newId: "design",
    });
    expect(step?.ready, detail).toBe(true);
    expect(postingFromDraft(step!.draft!, "manager", 1)?.seniority, detail).toBe(4);
  }
  expect(parsePosting("Hiring an analyst, no new grads").seniority).toBeUndefined();
  expect(parsePosting("Hiring a manager for new grads, $90k-$120k, remote").seniority).toBeUndefined();
  expect(parsePosting("Hiring a supervisor for new grads, $90k-$120k, remote").seniority).toBeUndefined();
  expect(parsePosting("No longer hiring new grads, hiring a data analyst, $90k-$120k, remote").seniority).toBeUndefined();
  expect(parsePosting("Hiring a data analyst, no longer seeking new grads, $90k-$120k, remote").seniority).toBeUndefined();
  expect(parsePosting("Hiring new grads, $90k-$120k, remote").seniority).toBe(1);
  expect(parsePosting("Hiring a lead to manage new grads, $90k-$120k, remote").seniority).toBe(4);
  expect(parsePosting("Hiring an analyst, recent graduates not eligible").seniority).toBeUndefined();
  expect(parsePosting("Hiring an analyst mentoring recent grads").seniority).toBeUndefined();
  expect(postingReplyQualified("yes, non-new-grad", { seniority: 1 })).toBe(true);
  expect(parsePosting("Hiring two new-grad designers")).toMatchObject({ openings: 2, seniority: 1 });
  expect(parsePosting("Hiring a new graduate, level 2").seniority).toBe(2);
});
