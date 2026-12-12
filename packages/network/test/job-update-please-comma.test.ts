import { describe, expect, it } from "vitest";
import { isPostingCommand } from "../src/jobs.ts";

describe('job-post updates beginning "Please,"', () => {
  it.each([
    "Please, update my data analyst post: 3 openings",
    "Please, change the pay on my data analyst post",
    "Please, update the job",
  ])("accepts %s", (body) => {
    expect(isPostingCommand(body)).toBe(true);
  });
});
