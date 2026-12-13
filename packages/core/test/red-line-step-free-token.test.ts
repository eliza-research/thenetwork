import { describe, expect, it } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("extractMemberRedLines step-free token", () => {
  it("reads step_free like wheelchair_accessible", () => {
    expect(extractMemberRedLines([], ["step_free"]).wheelchairNeeded).toBe(true);
    expect(extractMemberRedLines([], ["step-free"]).lowWalking).toBe(true);
    expect(extractMemberRedLines([], ["wheelchair"]).wheelchairNeeded).toBe(true);
  });
  it("controls: unrelated tokens stay clear", () => {
    expect(extractMemberRedLines([], ["steps"]).wheelchairNeeded).toBe(false);
  });
});
