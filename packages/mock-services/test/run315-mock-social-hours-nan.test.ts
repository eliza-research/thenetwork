import { describe, expect, test } from "vitest";
import { advanceSocialEngagement } from "../src/services/social.ts";

describe("mock-social-hours-nan", () => {
  test("mock-social-hours-nan", () => {
    expect(advanceSocialEngagement(ctx, NaN)).toEqual({ updatedPosts: 0, newClicks: 0 });
  });
});
