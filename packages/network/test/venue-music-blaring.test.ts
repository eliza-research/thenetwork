import { describe, expect, test } from "vitest";
import { venueFeedbackOf } from "../src/classify.ts";

describe("venue music blaring", () => {
  test("blaring music is a too-loud issue", () => {
    expect(venueFeedbackOf("the music was blaring").venueIssues).toContain("too_loud");
    expect(venueFeedbackOf("blaring music all night").venueIssues).toContain("too_loud");
    expect(venueFeedbackOf("it was too loud").venueIssues).toContain("too_loud");
  });
});
