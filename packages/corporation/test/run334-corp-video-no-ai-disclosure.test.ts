import { describe, expect, test } from "vitest";
import { DEFAULT_AI_DISCLOSURE_TEXT, isValidAiDisclosureNotice } from "../src/video-outreach.ts";

describe("corp-video-no-ai-disclosure", () => {
  test("corp-video-no-ai-disclosure", () => {
    expect(isValidAiDisclosureNotice("No AI here: a human agent will speak with you today.")).toBe(false);
    expect(isValidAiDisclosureNotice(DEFAULT_AI_DISCLOSURE_TEXT)).toBe(true);
    expect(isValidAiDisclosureNotice("You are speaking with an AI representative of The Network.")).toBe(true);
  });
});
