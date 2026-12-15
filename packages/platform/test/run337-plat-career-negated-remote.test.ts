import { describe, expect, test } from "vitest";
import { extractCareerTags } from "../src/external-recs/career.ts";

describe("plat-career-negated-remote", () => {
  test("plat-career-negated-remote", () => {
    expect(extractCareerTags(["Backend engineer, not remote, onsite only"], "fallback")).not.toContain("work_mode:remote");
    expect(extractCareerTags(["Backend engineer, remote role"], "fallback")).toContain("work_mode:remote");
    expect(extractCareerTags(["Backend engineer, isn't remote, onsite only"], "fallback")).not.toContain("work_mode:remote"); expect(extractCareerTags(["Backend engineer, remote-free, onsite only"], "fallback")).not.toContain("work_mode:remote");
  });
});
