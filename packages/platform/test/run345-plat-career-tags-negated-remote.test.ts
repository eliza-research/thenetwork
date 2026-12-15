import { describe, expect, test } from "vitest";
import { extractCareerTags } from "../src/external-recs/career.ts";

describe("plat-career-tags-negated-remote", () => {
  test("plat-career-tags-negated-remote", () => {
    const tags = extractCareerTags(["Backend engineer, not remote, hybrid"], "job_type:engineering");
    expect(tags).toContain("work_mode:hybrid");
    expect(tags).not.toContain("work_mode:remote");
    const both = extractCareerTags(["Backend engineer, not remote or hybrid"], "job_type:engineering");
    expect(both).not.toContain("work_mode:remote");
    expect(both).not.toContain("work_mode:hybrid");
    const fully = extractCareerTags(["Backend engineer, not fully remote, hybrid"], "job_type:engineering");
    expect(fully).not.toContain("work_mode:remote");
    expect(fully).toContain("work_mode:hybrid");
  });
});
