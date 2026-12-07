// spec/profileSuggestionReview.md, "Story: Review suggestions before they change my profile"
import { expect, test } from "vitest";
import { parseSuggestionReview } from "../service/profile-suggestion-review.ts";
import type { SuggestionOwner, SuggestionReviewBatch } from "../service/profile-suggestions.ts";

const now = Date.UTC(2026, 9, 17, 12);
const owner: SuggestionOwner = { userId: "own-user", organizationId: "own-org", personId: "person-1", app: "ntwrk", chatId: "own-chat" };
const batch: SuggestionReviewBatch = {
  id: "batch1", revision: 2, status: "pending", personId: "person-1", app: "ntwrk", chatId: "own-chat",
  expiresAt: now + 60_000, windowStart: now - 60_000, windowEnd: now, timezone: "America/Los_Angeles",
  retainOnDisconnect: false, allowedKinds: ["interest"],
  suggestions: [{ id: "sug1", source: "gmail", observedAt: now - 1000, kind: "interest", value: "I enjoy climbing", tags: ["climbing"], confidence: 0.7, scope: "agent_private" }],
};
const parse = (text: string) => parseSuggestionReview(text, batch, owner, now);

test("a polite suggestion review reply is read as the member's decision", () => {
  expect(parse("accept batch1.2 1 private")).toMatchObject({ decisions: [{ action: "accept", suggestionId: "sug1", scope: "agent_private" }] });
  expect(parse("accept batch1.2 1 private please")).toMatchObject({ decisions: [{ action: "accept", suggestionId: "sug1", scope: "agent_private" }] });
  expect(parse("please reject batch1.2 1")).toMatchObject({ decisions: [{ action: "reject", suggestionId: "sug1" }] });
  expect(parse("reject batch1.2 1, thanks!")).toMatchObject({ decisions: [{ action: "reject", suggestionId: "sug1" }] });
  expect(parse("thanks, accept batch1.2 1 matching")).toMatchObject({ decisions: [{ action: "accept", suggestionId: "sug1", scope: "matchable" }] });
  expect(parse("accept batch1.2 1 private pls")).toMatchObject({ decisions: [{ action: "accept", suggestionId: "sug1", scope: "agent_private" }] });
  expect(parse("thx, accept batch1.2 1 private")).toMatchObject({ decisions: [{ action: "accept", suggestionId: "sug1", scope: "agent_private" }] });
});

test("quoted, hypothetical, and questioned review replies stay unread", () => {
  expect(parse("should I accept batch1.2 1 private please?")).toBeNull();
  expect(parse("she said accept batch1.2 1 private please")).toBeNull();
  expect(parse("accept batch1.2 1 private?")).toBeNull();
  expect(parse("reject batch1.2 1 matching please")).toBeNull();
});
