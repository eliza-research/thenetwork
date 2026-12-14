import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("redline-daylight-hours-only", () => {
  test("redline-daylight-hours-only", () => {
    expect(extractRedLineTags("Daylight hours only")).toContain("daytime_only");
    expect(extractRedLineTags("Daytime only please")).toContain("daytime_only");
  });
});
