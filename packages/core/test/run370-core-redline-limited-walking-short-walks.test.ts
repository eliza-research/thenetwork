import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-limited-walking-short-walks", () => {
  test("core-redline-limited-walking-short-walks", () => {
    expect(extractMemberRedLines([], ["limited_walking"]).lowWalking).toBe(true); expect(extractMemberRedLines([], ["short_walks_only"]).lowWalking).toBe(true);
    expect(extractMemberRedLines([], ["low_walking"]).lowWalking).toBe(true); expect(extractMemberRedLines([], ["coffee"]).lowWalking).toBe(false);
  });
});
