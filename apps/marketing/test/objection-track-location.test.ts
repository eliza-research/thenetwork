import { describe, expect, test } from "vitest";
import { matchSocialObjection } from "../src/constants.ts";

describe("objection track location", () => {
  test("track my location is a privacy objection", () => {
    expect(matchSocialObjection("Will you track my location?")).toBe("privacy_data");
    expect(matchSocialObjection("Is my data private?")).toBe("privacy_data");
  });
});
