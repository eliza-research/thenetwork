import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("matchSocialObjection uninterested", () => {
  test("uninterested and no interest opt out", () => {
    expect(matchSocialObjection("uninterested")).toBe("opt_out_stop");
    expect(matchSocialObjection("I'm uninterested, thanks")).toBe("opt_out_stop");
    expect(matchSocialObjection("no interest")).toBe("opt_out_stop");
    expect(matchSocialObjection("interested, tell me more")).not.toBe("opt_out_stop");
  });
});
