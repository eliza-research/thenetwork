import { describe, expect, test } from "vitest";
import { isPostingCommand, parsePosting } from "../src/jobs.ts";

describe("posting job opening command", () => {
  test("job opening and open role start a posting with the named title", () => {
    expect(isPostingCommand("hiring: cook, remote")).toBe(true);
    expect(isPostingCommand("job opening: cook, remote")).toBe(true);
    expect(parsePosting("job opening: cook, remote").title).toBe("cook");
    expect(isPostingCommand("open role: cook, remote")).toBe(true);
    expect(parsePosting("open role: cook, remote").title).toBe("cook");
  });

  test("a question about an opening is not a posting command", () => {
    expect(isPostingCommand("job opening: cook?")).toBe(false);
    expect(isPostingCommand("is there a job opening: cook")).toBe(false);
  });
});
