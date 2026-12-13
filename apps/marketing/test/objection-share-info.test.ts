import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection share info", () => {
  test("share my info/details is a privacy objection", () => {
    expect(matchSocialObjection("Will you share my info?")).toBe("privacy_data");
    expect(matchSocialObjection("Do you share my details?")).toBe("privacy_data");
  });
});
