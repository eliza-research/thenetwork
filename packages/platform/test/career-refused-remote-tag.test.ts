import { describe, expect, test } from "vitest";
import { extractCareerTags } from "../src/external-recs/index.ts";

describe("refused remote work-mode tags", () => {
  test("does not tag a job that refuses remote or hybrid work with that mode", () => {
    expect(extractCareerTags(["Software Engineer", "Austin, TX (not remote)"], "ashby", "Hire"))
      .not.toContain("work_mode:remote");
    const onsite = extractCareerTags(
      ["Software Engineer", "No remote or hybrid, onsite in Austin"], "ashby", "Hire");
    expect(onsite).not.toContain("work_mode:remote");
    expect(onsite).not.toContain("work_mode:hybrid");
    expect(extractCareerTags(["Software Engineer", "Remote work is not available"], "ashby", "Hire"))
      .not.toContain("work_mode:remote");
  });

  test("keeps genuine remote and hybrid tags", () => {
    expect(extractCareerTags(["Software Engineer", "Remote - Austin, TX"], "ashby", "Hire"))
      .toContain("work_mode:remote");
    const hybrid = extractCareerTags(["Software Engineer", "Hybrid in Austin, not remote"], "ashby", "Hire");
    expect(hybrid).toContain("work_mode:hybrid");
    expect(hybrid).not.toContain("work_mode:remote");
    const remote = extractCareerTags(["Software Engineer", "Not hybrid, remote"], "ashby", "Hire");
    expect(remote).toContain("work_mode:remote");
    expect(remote).not.toContain("work_mode:hybrid");
  });
});
