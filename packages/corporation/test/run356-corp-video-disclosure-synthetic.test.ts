import { describe, expect, test } from "vitest";
import { isValidAiDisclosureNotice } from "../src/video-outreach.ts";

describe("corp-video-disclosure-synthetic", () => {
  test("corp-video-disclosure-synthetic", () => {
    expect(isValidAiDisclosureNotice("You are speaking with a synthetic avatar.")).toBe(true);
    expect(isValidAiDisclosureNotice("This is a computer-generated representative.")).toBe(true);
    expect(isValidAiDisclosureNotice("You are speaking with a friendly person.")).toBe(false);
  });
});
