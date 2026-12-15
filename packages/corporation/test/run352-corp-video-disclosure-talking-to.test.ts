import { describe, expect, test } from "vitest";
import { isValidAiDisclosureNotice } from "../src/video-outreach.ts";

describe("corp-video-disclosure-talking-to", () => {
  test("corp-video-disclosure-talking-to", () => {
    expect(isValidAiDisclosureNotice("You are talking to an AI on this call.")).toBe(true);
    expect(isValidAiDisclosureNotice("You are not talking to an AI on this call.")).toBe(false);
    expect(isValidAiDisclosureNotice("You are speaking with an AI representative.")).toBe(true);
  });
});
