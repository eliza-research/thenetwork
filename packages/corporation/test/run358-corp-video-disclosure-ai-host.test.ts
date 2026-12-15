import { describe, expect, test } from "vitest";
import { isValidAiDisclosureNotice } from "../src/video-outreach.ts";

describe("corp-video-disclosure-ai-host", () => {
  test("corp-video-disclosure-ai-host", () => {
    expect(isValidAiDisclosureNotice("This AI host will guide your tour today.")).toBe(true);
    expect(isValidAiDisclosureNotice("Our automated presenter leads this session.")).toBe(true);
    expect(isValidAiDisclosureNotice("A friendly person will guide your tour.")).toBe(false);
  });
});
