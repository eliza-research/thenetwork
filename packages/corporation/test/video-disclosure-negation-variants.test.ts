import { describe, expect, it } from "vitest";
import { DEFAULT_AI_DISCLOSURE_TEXT, isValidAiDisclosureNotice } from "../src/video-outreach.ts";

describe("isValidAiDisclosureNotice negation variants", () => {
  it("rejects disclosures that deny the AI in other common phrasings, keeps real disclosures", () => {
    expect(isValidAiDisclosureNotice("You aren't talking to an AI agent; a human representative is speaking with you.")).toBe(false);
    expect(isValidAiDisclosureNotice("I am not any AI agent; a human representative is speaking with you.")).toBe(false);
    expect(isValidAiDisclosureNotice("I am a human, not some AI agent speaking with you today.")).toBe(false);
    expect(isValidAiDisclosureNotice(DEFAULT_AI_DISCLOSURE_TEXT)).toBe(true);
    expect(isValidAiDisclosureNotice("You are speaking with an autonomous AI representative of The Network.")).toBe(true);
  });
});
