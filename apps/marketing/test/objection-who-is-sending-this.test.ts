import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection-who-is-sending-this", () => {
  test("objection-who-is-sending-this", () => {
    expect(matchSocialObjection("Who is sending this?")).toBe("privacy_data");
    expect(matchSocialObjection("Who gave you my number?")).toBe("privacy_data");
  });
});
