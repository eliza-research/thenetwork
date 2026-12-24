import { describe, expect, test } from "vitest";
import {
  isCareerGigDetails, isCareerGigSearchDetails, isCareerJobDetails, isCareerSearchDetails,
} from "../src/packs/career/schema.ts";

describe("career intent details need a boundary, not a bare prefix", () => {
  test("exact and space-suffixed forms still classify", () => {
    expect(isCareerJobDetails("career:job")).toBe(true);
    expect(isCareerJobDetails("career:job openings")).toBe(true);
    expect(isCareerGigDetails("career:gig")).toBe(true);
    expect(isCareerSearchDetails("career:search")).toBe(true);
    expect(isCareerGigSearchDetails("career:gig_search")).toBe(true);
  });

  test("lookalike tags do not classify as postings or searches", () => {
    expect(isCareerJobDetails("career:job_type:full_time")).toBe(false);
    expect(isCareerGigDetails("career:gig_worker")).toBe(false);
    expect(isCareerGigDetails("career:gig_rate:hourly:5000-6000")).toBe(false);
    expect(isCareerGigDetails("career:gig_search")).toBe(false);
    expect(isCareerSearchDetails("career:searching")).toBe(false);
    expect(isCareerGigSearchDetails("career:gig_searching")).toBe(false);
  });
});
