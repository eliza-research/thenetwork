import { expect, test } from "vitest";
import { parsePosting, postingFromDraft, postingReplyQualified, readPostingText } from "../src/jobs.ts";

test("contractor reads as the contract job type it states", () => {
  expect(parsePosting("We're hiring a data analyst, contractor, $90k-$120k, remote").jobType).toBe("contract");
  expect(parsePosting("Contractor role: data analyst, $90k-$120k, remote").jobType).toBe("contract");
  expect(parsePosting("We're hiring a data analyst, independent contractor, $90k-$120k, remote").jobType).toBe("contract");
  expect(parsePosting("We're hiring contractors, $90k-$120k, remote").jobType).toBe("contract");
});

test("existing job types and refusals are unchanged", () => {
  expect(parsePosting("We're hiring a data analyst, contract, $90k-$120k, remote").jobType).toBe("contract");
  expect(parsePosting("We're hiring a data analyst, full-time, $90k-$120k, remote").jobType).toBe("full_time");
  expect(parsePosting("We're hiring a data analyst, not a contractor, $90k-$120k, remote").jobType).toBeUndefined();
  expect(parsePosting("We're hiring a data analyst, not an independent contractor, $90k-$120k, remote").jobType).toBeUndefined();
  expect(parsePosting("We're hiring a data analyst, isn't a contractor, $90k-$120k, remote").jobType).toBeUndefined();
  expect(parsePosting("We're hiring data analysts, aren't contractors, $90k-$120k, remote").jobType).toBeUndefined();
  expect(parsePosting("We're hiring a data analyst, don't want contractors, $90k-$120k, remote").jobType).toBeUndefined();
  expect(parsePosting("We're hiring a data analyst, won't hire contractors, $90k-$120k, remote").jobType).toBeUndefined();
  expect(parsePosting("We're hiring a data analyst, don't accept contractors, $90k-$120k, remote").jobType).toBeUndefined();
  expect(parsePosting("We're hiring a data analyst, contractors not available, $90k-$120k, remote").jobType).toBeUndefined();
  expect(parsePosting("We're hiring a data analyst, not a contractor, contract-to-hire, $90k-$120k, remote").jobType).toBe("contract");
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote").jobType).toBeUndefined();
});

test("declined contractors and colleagues are not the manager's advertised employment type", () => {
  for (const clause of [
    "not an independent contractor", "no independent contractors", "contractors not allowed",
    "not looking for contractors", "working with contractors", "managing independent contractors",
    "mentoring contractors", "who trains her contractor", "supervising interns and contractors",
  ]) {
    const step = readPostingText("Hiring an editor, level 2, $90k-$120k, remote, " + clause, {
      postings: [], newId: "editor", storedPosting: () => undefined,
    });
    expect(step?.ready, clause).toBe(true);
    expect(postingFromDraft(step!.draft!, "manager", 1)?.jobType, clause).toBeUndefined();
  }
  expect(parsePosting("Hiring an editor, contractor, not fulltime").jobType).toBe("contract");
  expect(parsePosting("Hiring a contractor mentoring interns").jobType).toBe("contract");
  expect(postingReplyQualified("Yes, non-contractor", { jobType: "contract" })).toBe(true);
  expect(postingReplyQualified("Yes, isn't a contractor", { jobType: "contract" })).toBe(true);
});
