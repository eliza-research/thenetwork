import { describe, expect, test } from "vitest";
import { lintComplianceCopy } from "../src/pacing/compliance.ts";

function aiDisclosure(text: string) {
  return lintComplianceCopy({ channel: "social", text, isAiGenerated: true });
}

function emailWithFooter(footer: string) {
  return lintComplianceCopy({
    channel: "email",
    transport: "gmail_local",
    subject: "Quick intro",
    text: `Hello from SoHo. Sent by The Network's AI assistant. The Network Ops, 228 Park Ave S, New York, NY 10003. ${footer}`,
    isCommercial: true,
    isAiGenerated: true,
  });
}

describe("compliance copy lint reads plain disclosure spellings", () => {
  test("plain AI disclosure sentences satisfy the disclosure check", () => {
    for (const text of [
      "Sent by AI on behalf of The Network.",
      "This note was written by AI.",
      "I am an AI writing on behalf of The Network.",
      "An AI-powered assistant drafted this note.",
      "This is an automated AI message.",
    ]) {
      expect(aiDisclosure(text).violations).not.toContain("missing_ai_disclosure");
    }
    expect(aiDisclosure("Hello from SoHo, see you Saturday.").violations).toContain("missing_ai_disclosure");
    expect(aiDisclosure("Our AI research team wrote this by hand.").violations).toContain("missing_ai_disclosure");
    for (const text of [
      "This note was not written by AI.",
      "This message was never sent by AI.",
      "This note wasn't drafted by AI.",
    ]) {
      expect(aiDisclosure(text).violations).toContain("missing_ai_disclosure");
      expect(aiDisclosure(text).violations).toContain("prohibited_claim");
    }
  });

  test("opt_out and manage-your-preferences footers satisfy the unsubscribe check", () => {
    for (const footer of [
      "To opt_out, reply to this email.",
      "Manage your preferences at any time.",
      "Unsubscribe anytime.",
      "Opt out anytime.",
    ]) {
      expect(emailWithFooter(footer).violations).not.toContain("missing_unsubscribe_copy");
    }
    expect(emailWithFooter("Reply to this email with questions.").violations).toContain("missing_unsubscribe_copy");
  });
});
