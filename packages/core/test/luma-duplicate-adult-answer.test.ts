import { describe, expect, it } from "vitest";
import { normalizeLumaWebhookEvent } from "../src/externalEvents.ts";

function guestWebhook(registration_answers: unknown[]) {
  return normalizeLumaWebhookEvent({
    type: "guest.registered",
    created_at: "2026-06-01T12:00:00Z",
    data: {
      id: "g_1",
      event: { id: "evt_1" },
      user_first_name: "Sam",
      approval_status: "pending_approval",
      registration_answers,
    },
  });
}

describe("normalizeLumaWebhookEvent duplicate 18+ screening answers", () => {
  it("fails closed when a failing 18+ answer is followed by a passing 18+ answer", () => {
    const res = guestWebhook([
      { question_id: "adult_18_plus", label: "Are you 18 or older?", answer: "I am 16" },
      { question_id: "adult_18_plus", label: "Are you 18 or older?", answer: "Yes, 25" },
      { question_id: "interest_detail", label: "What are you into?", answer: "Chess and coffee" },
    ]);
    expect(res.kind).toBe("rsvp");
    if (res.kind === "rsvp") {
      expect(res.confirmedAdult18Plus).toBe(false);
      expect(res.answeredScreeningQuestion).toBe(false);
    }
  });

  it("fails closed when a passing 18+ answer is followed by a failing 18+ answer", () => {
    const res = guestWebhook([
      { question_id: "adult_18_plus", label: "Are you 18 or older?", answer: "Yes" },
      { question_id: "adult_18_plus", label: "18+ confirmation", answer: "No" },
      { question_id: "interest_detail", label: "What are you into?", answer: "Chess and coffee" },
    ]);
    expect(res.kind).toBe("rsvp");
    if (res.kind === "rsvp") {
      expect(res.confirmedAdult18Plus).toBe(false);
      expect(res.answeredScreeningQuestion).toBe(false);
    }
  });

  it("passes when every 18+ answer confirms adulthood and skips non-object entries", () => {
    const res = guestWebhook([
      null,
      { question_id: "adult_18_plus", label: "Are you 18 or older?", answer: "Yes, 28" },
      { question_id: "interest_detail", label: "What are you into?", answer: "Board games" },
    ]);
    expect(res.kind).toBe("rsvp");
    if (res.kind === "rsvp") {
      expect(res.confirmedAdult18Plus).toBe(true);
      expect(res.answeredScreeningQuestion).toBe(true);
    }
  });
});
