import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("core-redline-step-free-seated", () => {
  test("core-redline-step-free-seated", () => {
    { expect(extractMemberRedLines([], ["step_free"]).wheelchairNeeded).toBe(true); expect(extractMemberRedLines([], ["elevator_access"]).wheelchairNeeded).toBe(true); expect(extractMemberRedLines([], ["minimal_walking"]).lowWalking).toBe(true); expect(extractMemberRedLines([], ["seated_only"]).lowWalking).toBe(true); expect(extractMemberRedLines([], ["no_stairs"]).lowWalking).toBe(true); }
    { expect(extractMemberRedLines([], ["wheelchair_accessible"]).wheelchairNeeded).toBe(true); expect(extractMemberRedLines([], ["coffee"]).lowWalking).toBe(false); }
  });
});
