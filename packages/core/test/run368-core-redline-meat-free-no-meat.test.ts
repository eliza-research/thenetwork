import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-meat-free-no-meat", () => {
  test("core-redline-meat-free-no-meat", () => {
    expect(extractMemberRedLines([], ["meat_free"]).vegetarian).toBe(true); expect(extractMemberRedLines([], ["no_meat"]).vegetarian).toBe(true);
    expect(extractMemberRedLines([], ["vegetarian"]).vegetarian).toBe(true); expect(extractMemberRedLines([], ["coffee"]).vegetarian).toBe(false);
  });
});
