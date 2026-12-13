import { describe, expect, it } from "vitest";
import { DEFAULT_AI_DISCLOSURE_TEXT, isValidAiDisclosureNotice } from "../src/video-outreach.ts";

describe("isValidAiDisclosureNotice no-AI phrasing", () => {
  it("rejects notices that say there is no AI, keeps real disclosures", () => {
    expect(isValidAiDisclosureNotice("No AI agent is involved; a human representative is speaking with you.")).toBe(false);
    expect(isValidAiDisclosureNotice("This call is without an AI avatar; a human agent leads it.")).toBe(false);
    expect(isValidAiDisclosureNotice(DEFAULT_AI_DISCLOSURE_TEXT)).toBe(true);
    expect(isValidAiDisclosureNotice("You are speaking with an AI agent, no human is involved in this call.")).toBe(true);
  });
});
