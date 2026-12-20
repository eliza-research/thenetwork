import { expect, test } from "vitest";
import { parseSuggestionReview } from "../service/profile-suggestion-review.ts";
import type { SuggestionOwner, SuggestionReviewBatch } from "../service/profile-suggestions.ts";

const owner: SuggestionOwner = {
  userId: "user-1", organizationId: "org-1", personId: "person-1", app: "ntwrk", chatId: "chat-1",
};
const batch: SuggestionReviewBatch = {
  id: "Batch_1", revision: 2, status: "pending", personId: "person-1", app: "ntwrk", chatId: "chat-1",
  expiresAt: 2_000, windowStart: 0, windowEnd: 1_000, timezone: "America/New_York", retainOnDisconnect: false,
  allowedKinds: ["interest"],
  suggestions: [{
    id: "suggestion-1", source: "gmail", observedAt: 500, kind: "interest", value: "trail running",
    tags: [], confidence: 0.9, scope: "agent_private",
  }],
};

test("a suggestion review command reads the same in any letter case, with the batch token still exact", () => {
  expect(parseSuggestionReview("ACCEPT Batch_1.2 1 PRIVATE", batch, owner, 1_000)).toEqual({
    batchId: "Batch_1", revision: 2,
    decisions: [{ action: "accept", suggestionId: "suggestion-1", scope: "agent_private" }],
  });
  expect(parseSuggestionReview("accept Batch_1.2 1 Matching", batch, owner, 1_000)?.decisions[0]?.scope).toBe("matchable");
  expect(parseSuggestionReview("REJECT Batch_1.2 1", batch, owner, 1_000)?.decisions[0]?.action).toBe("reject");
  expect(parseSuggestionReview("EDIT Batch_1.2 1: road running", batch, owner, 1_000)?.decisions[0]?.editedValue).toBe("road running");
  expect(parseSuggestionReview("ACCEPT batch_1.2 1 PRIVATE", batch, owner, 1_000)).toBeNull();
});
