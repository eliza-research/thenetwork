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
    const neither = extractCareerTags(["Backend engineer, neither remote nor hybrid"], "job_type:engineering");
    expect(neither).not.toContain("work_mode:remote");
    expect(neither).not.toContain("work_mode:hybrid");
    const nor = extractCareerTags(["Backend engineer, not remote nor hybrid"], "job_type:engineering");
    expect(nor).not.toContain("work_mode:remote");
    expect(nor).not.toContain("work_mode:hybrid");
    const allowed = extractCareerTags(["Backend engineer, remote not allowed, hybrid"], "job_type:engineering");
    expect(allowed).not.toContain("work_mode:remote");
    expect(allowed).toContain("work_mode:hybrid");
  });
});
