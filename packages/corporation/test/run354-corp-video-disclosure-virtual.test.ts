import { describe, expect, test } from "vitest";
import { isValidAiDisclosureNotice } from "../src/video-outreach.ts";

describe("corp-video-disclosure-virtual", () => {
  test("corp-video-disclosure-virtual", () => {
    expect(isValidAiDisclosureNotice("Notice: you are chatting with a virtual assistant from The Network.")).toBe(true);
    expect(isValidAiDisclosureNotice("Notice: you are chatting with a human assistant from The Network.")).toBe(false);
  });
});
