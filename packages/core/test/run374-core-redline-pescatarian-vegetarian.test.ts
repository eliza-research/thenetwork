import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-pescatarian-vegetarian", () => {
  test("core-redline-pescatarian-vegetarian", () => {
    expect(extractMemberRedLines([], ["pescatarian"]).vegetarian).toBe(true);
    expect(extractMemberRedLines([], ["vegetarian"]).vegetarian).toBe(true); expect(extractMemberRedLines([], ["coffee"]).vegetarian).toBe(false);
  });
});
