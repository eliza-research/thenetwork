import { describe, expect, it } from "vitest";
import { parseSuggestionReview } from "../service/profile-suggestion-review.ts";
import type { SuggestionOwner, SuggestionReviewBatch } from "../service/profile-suggestions.ts";

const NOW = 1_800_000_000_000;
const owner: SuggestionOwner = { userId: "u1", organizationId: "o1", personId: "p1", app: "ntwrk", chatId: "c1" };
const batch: SuggestionReviewBatch = {
  id: "Batch_1", revision: 2, status: "pending", personId: "p1", app: "ntwrk", chatId: "c1",
  expiresAt: NOW + 60_000, windowStart: NOW - 60_000, windowEnd: NOW, timezone: "UTC",
  retainOnDisconnect: true, allowedKinds: ["interest"],
  suggestions: [{ id: "s1", source: "gmail", observedAt: NOW - 1_000, kind: "interest", value: "trail running", tags: [], confidence: 0.9, scope: "matchable" }],
};

describe("suggestion review command case", () => {
  it("reads capitalised verbs and scopes like the rendered commands", () => {
    expect(parseSuggestionReview("ACCEPT Batch_1.2 1 PRIVATE", batch, owner, NOW)?.decisions)
      .toEqual([{ action: "accept", suggestionId: "s1", scope: "agent_private" }]);
    expect(parseSuggestionReview("ReJeCt Batch_1.2 1", batch, owner, NOW)?.decisions)
      .toEqual([{ action: "reject", suggestionId: "s1" }]);
    expect(parseSuggestionReview("EDIT Batch_1.2 1: Trail Running Club", batch, owner, NOW)?.decisions)
      .toEqual([{ action: "accept", suggestionId: "s1", editedValue: "Trail Running Club" }]);
    expect(parseSuggestionReview("accept Batch_1.2 1 Matching", batch, owner, NOW)?.decisions)
      .toEqual([{ action: "accept", suggestionId: "s1", scope: "matchable" }]);
  });

  it("keeps the batch token case-sensitive and refuses unknown verbs", () => {
    expect(parseSuggestionReview("accept batch_1.2 1 private", batch, owner, NOW)).toBeNull();
    expect(parseSuggestionReview("keep Batch_1.2 1", batch, owner, NOW)).toBeNull();
    expect(parseSuggestionReview("accept Batch_1.2 1 private", batch, owner, NOW)?.decisions)
      .toEqual([{ action: "accept", suggestionId: "s1", scope: "agent_private" }]);
  });
});
