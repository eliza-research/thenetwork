import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-dotted-token", () => {
  test("core-redline-dotted-token", () => {
    { expect(extractMemberRedLines([{ tags: ["gluten.free"], value: "" } as never]).glutenFree).toBe(true); expect(extractMemberRedLines([], ["women.only"]).womenOnly).toBe(true); }
    { expect(extractMemberRedLines([{ tags: ["gluten_free"], value: "" } as never]).glutenFree).toBe(true); expect(extractMemberRedLines([], ["live.music"]).hasVenueRedLines).toBe(false); }
  });
  test("run349 follow-up", () => {
    expect(extractMemberRedLines([], ["women.only."]).womenOnly).toBe(true);
    expect(extractMemberRedLines([{ tags: ["gluten..free"], value: "" } as never]).glutenFree).toBe(true);
    expect(extractMemberRedLines([], [".women.only"]).womenOnly).toBe(true);
  });
});
